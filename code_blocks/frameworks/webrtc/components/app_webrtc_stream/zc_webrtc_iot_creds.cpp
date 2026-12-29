/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * AWS credentials for KVS signaling, from the flashed IoT certificate.
 *
 * The AWS IoT credential provider is one mutual-TLS GET:
 *
 *   GET https://<credential endpoint>/role-aliases/<role alias>/credentials
 *   x-amzn-iot-thingname: <thing>
 *
 * answered with {"credentials":{"accessKeyId","secretAccessKey","sessionToken",
 * "expiration"}} — short-lived keys with whatever the role alias's IAM role
 * allows. The KVS SDK's own IoT provider does the same call but reads the
 * certificate and key from FILES; ours live in fctry, so the call is made here and
 * handed to KVS through its credential callback, which it re-invokes on expiry.
 *
 * WHY IT RUNS ON THE INTERNAL STACK. KVS calls the callback from tasks whose
 * stacks are in PSRAM (webrtc_run, esp_workq_task, reconnecter). The TLS
 * handshake itself would be fine there, but its stack appetite is not, and the
 * one place we know has the room is the framework's resident worker.
 */

#include "zc_webrtc_internal.h"
#include "app_webrtc_stream.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <esp_crt_bundle.h>
#include <esp_http_client.h>
#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <mbedtls/platform_util.h>
#include <mbedtls/ssl.h>

/* 7168: the most the worker lends. Measured in the emulator, the mTLS HTTPS
 * GET with the certificate bundle leaves the worker's 8 KB stack at least
 * 4.4 KB free on the ESP32-S3 and 5.2 KB on the ESP32-P4, so it needs well
 * under half of this. */
#define FETCH_STACK       7168
#define FETCH_TIMEOUT_MS  30000
#define RESPONSE_MAX      4096

typedef struct {
    char    *access_key;
    char    *secret_key;
    char    *session_token;
    uint32_t expires_in;      /* seconds from now */
} zc_creds_t;

typedef struct {
    zc_creds_t *result;
    char        error[96];
    int         refcount;     /* GCC builtins — C++ translation unit */
} fetch_ctx_t;

static char s_last_result[128] = "not fetched yet";

const char *zc_webrtc_last_fetch_result(void) { return s_last_result; }

static void creds_free(zc_creds_t *c)
{
    if (c == NULL) return;
    if (c->access_key) mbedtls_platform_zeroize(c->access_key, strlen(c->access_key));
    if (c->secret_key) mbedtls_platform_zeroize(c->secret_key, strlen(c->secret_key));
    if (c->session_token) mbedtls_platform_zeroize(c->session_token, strlen(c->session_token));
    free(c->access_key);
    free(c->secret_key);
    free(c->session_token);
    free(c);
}

/* The string value of "key": in a flat JSON object, unescaping "\/" (the only
 * escape these base64-ish values carry). malloc'd, or NULL. */
static char *json_string(const char *json, const char *key)
{
    char needle[48];
    snprintf(needle, sizeof(needle), "\"%s\"", key);
    const char *p = strstr(json, needle);
    if (p == NULL) return NULL;
    p = strchr(p + strlen(needle), ':');
    if (p == NULL) return NULL;
    p = strchr(p, '"');
    if (p == NULL) return NULL;
    p++;
    const char *end = p;
    while (*end && *end != '"') end += (*end == '\\' && end[1]) ? 2 : 1;
    if (*end != '"') return NULL;
    char *out = (char *)malloc(end - p + 1);
    if (out == NULL) return NULL;
    size_t n = 0;
    for (const char *q = p; q < end; q++) {
        if (*q == '\\' && q + 1 < end) q++;
        out[n++] = *q;
    }
    out[n] = '\0';
    return out;
}

/* "2026-10-12T10:00:00Z" → seconds the set may be used for, from now (the
 * device clock is SNTP-synced before KVS starts — SigV4 depends on it). KVS
 * refreshes only once that time has passed, so the answer stops short of the
 * real expiry by a tenth (at least a minute), as KVS's own IoT provider does.
 * 0: already past that point, or unreadable. Days arithmetic instead of
 * timegm(), which newlib does not ship. */
static uint32_t usable_seconds(const char *iso)
{
    int Y, M, D, h, m, s;
    if (iso == NULL || sscanf(iso, "%d-%d-%dT%d:%d:%d", &Y, &M, &D, &h, &m, &s) != 6) return 0;
    if (M <= 2) { Y -= 1; M += 12; }
    long days = 365L * Y + Y / 4 - Y / 100 + Y / 400 + (153 * (M - 3) + 2) / 5 + D - 719469;
    long long at = (long long)days * 86400 + h * 3600 + m * 60 + s;
    long long left = at - (long long)time(NULL);
    long long margin = left / 10 > 60 ? left / 10 : 60;
    return left > margin ? (uint32_t)(left - margin) : 0;
}

static void ctx_release(fetch_ctx_t *ctx)
{
    if (__atomic_fetch_sub(&ctx->refcount, 1, __ATOMIC_ACQ_REL) != 1) return;
    creds_free(ctx->result);
    free(ctx);
}

static void fetch_work(void *arg)
{
    fetch_ctx_t *ctx = (fetch_ctx_t *)arg;
    char url[320];
    char thing[sizeof(g_zc_webrtc_thing)];
    char *cert = NULL, *key = NULL;

    zc_webrtc_cfg_lock();
    snprintf(url, sizeof(url), "https://%s/role-aliases/%s/credentials",
             g_zc_webrtc_endpoint, g_zc_webrtc_role_alias);
    strlcpy(thing, g_zc_webrtc_thing, sizeof(thing));
    if (g_zc_webrtc_cert) cert = strdup(g_zc_webrtc_cert);
    if (g_zc_webrtc_key) key = strdup(g_zc_webrtc_key);
    zc_webrtc_cfg_unlock();

    char *body = (char *)calloc(1, RESPONSE_MAX);
    esp_http_client_handle_t client = NULL;
    if (cert == NULL || key == NULL || body == NULL) {
        strlcpy(ctx->error, cert && key ? "out of memory" : "no certificate or key", sizeof(ctx->error));
        goto out;
    }

    {
        esp_http_client_config_t cfg = {};
        cfg.url = url;
        cfg.method = HTTP_METHOD_GET;
        cfg.client_cert_pem = cert;
        cfg.client_key_pem = key;
        cfg.crt_bundle_attach = esp_crt_bundle_attach;
        cfg.timeout_ms = 15000;
        client = esp_http_client_init(&cfg);
    }
    if (client == NULL) {
        strlcpy(ctx->error, "http client init failed", sizeof(ctx->error));
        goto out;
    }
    esp_http_client_set_header(client, "x-amzn-iot-thingname", thing);

    {
        esp_err_t err = esp_http_client_open(client, 0);
        if (err != ESP_OK) {
            int tls = 0, flags = 0;
            esp_http_client_get_and_clear_last_tls_error(client, &tls, &flags);
            /* AWS IoT drops a certificate it does not know during the handshake,
             * so it never gets to answer with an HTTP 403. */
            if (abs(tls) == -MBEDTLS_ERR_SSL_FATAL_ALERT_MESSAGE) {   /* esp-tls keeps the code's magnitude */
                strlcpy(ctx->error, "the endpoint refused this certificate: is it registered and active in AWS IoT?",
                        sizeof(ctx->error));
            } else {
                snprintf(ctx->error, sizeof(ctx->error), "connect to the endpoint failed (%s)", esp_err_to_name(err));
            }
            goto out;
        }
        esp_http_client_fetch_headers(client);
        int status = esp_http_client_get_status_code(client);
        int total = 0;
        for (;;) {
            int n = esp_http_client_read(client, body + total, RESPONSE_MAX - 1 - total);
            if (n <= 0) break;
            total += n;
            if (total >= RESPONSE_MAX - 1) break;
        }
        body[total] = '\0';
        if (status != 200) {
            /* AWS answers {"message": "..."} — the most useful thing to show. */
            char *msg = json_string(body, "message");
            snprintf(ctx->error, sizeof(ctx->error), "HTTP %d%s%s", status, msg ? ": " : "", msg ? msg : "");
            free(msg);
            goto out;
        }
    }

    {
        zc_creds_t *c = (zc_creds_t *)calloc(1, sizeof(zc_creds_t));
        char *expiration = json_string(body, "expiration");
        if (c != NULL) {
            c->access_key = json_string(body, "accessKeyId");
            c->secret_key = json_string(body, "secretAccessKey");
            c->session_token = json_string(body, "sessionToken");
            c->expires_in = usable_seconds(expiration);
        }
        free(expiration);
        if (c == NULL || !c->access_key || !c->secret_key || !c->session_token) {
            creds_free(c);
            strlcpy(ctx->error, "unexpected response from the credential provider", sizeof(ctx->error));
            goto out;
        }
        if (c->expires_in == 0) {
            creds_free(c);
            strlcpy(ctx->error, "credentials already expired (is the clock right?)", sizeof(ctx->error));
            goto out;
        }
        ctx->result = c;
    }

out:
    if (client) esp_http_client_cleanup(client);
    if (body) { mbedtls_platform_zeroize(body, RESPONSE_MAX); free(body); }
    if (key) { mbedtls_platform_zeroize(key, strlen(key)); free(key); }
    free(cert);
    /* The work's reference: dropped here, so a fetch that outlived its caller
     * (a timeout) frees and wipes its own result. */
    ctx_release(ctx);
}


/* The sets handed to KVS. Three of its tasks call in (webrtc_run, esp_workq,
 * the reconnecter), each copying the strings right after the call returns, and
 * their refreshes can overlap. So a set is freed only once CREDS_KEEP newer ones
 * exist: the one a caller was just handed survives the other callers' swaps.
 * The swap is under a spinlock; the free (a wipe) is outside it. */
#define CREDS_KEEP 3
static zc_creds_t *s_creds[CREDS_KEEP];      /* [0] newest */
static portMUX_TYPE s_creds_lock = portMUX_INITIALIZER_UNLOCKED;

int zc_webrtc_fetch_iot_credentials(uint64_t user_data,
                                    const char **pAccessKey, uint32_t *pAccessKeyLen,
                                    const char **pSecretKey, uint32_t *pSecretKeyLen,
                                    const char **pSessionToken, uint32_t *pSessionTokenLen,
                                    uint32_t *pExpiration)
{
    (void)user_data;
    /* The expiry handed to KVS is counted from this chip's clock. Before it is
     * set (SNTP, or in split mode the companion), the set would look decades
     * long and KVS would never ask again once the clock jumps: refused until
     * the clock is real, and KVS retries. */
    if (time(NULL) < 1700000000) {
        snprintf(s_last_result, sizeof(s_last_result), "waiting for the clock (SNTP has not set it)");
        ESP_LOGW(ZC_WEBRTC_TAG, "AWS credentials: %s", s_last_result);
        return -1;
    }
    fetch_ctx_t *ctx = (fetch_ctx_t *)calloc(1, sizeof(fetch_ctx_t));
    if (ctx == NULL) return -1;
    /* One reference for us, one for the work — on a timeout it may still run. */
    __atomic_store_n(&ctx->refcount, 2, __ATOMIC_RELEASE);

    esp_err_t err = zc_webrtc_run_on_internal_stack(fetch_work, ctx, FETCH_STACK, FETCH_TIMEOUT_MS);
    zc_creds_t *creds = NULL;
    if (err == ESP_OK) {
        creds = ctx->result;
        ctx->result = NULL;
        if (creds == NULL) {
            snprintf(s_last_result, sizeof(s_last_result), "failed: %s", ctx->error);
        }
    } else {
        snprintf(s_last_result, sizeof(s_last_result), "failed: %s", esp_err_to_name(err));
        /* A timed-out fetch still runs and drops its own reference; any other
         * error means it never ran, so its reference is dropped here. */
        if (err != ESP_ERR_TIMEOUT) ctx_release(ctx);
    }
    ctx_release(ctx);                     /* ours */

    if (creds == NULL) {
        ESP_LOGE(ZC_WEBRTC_TAG, "AWS credentials: %s — check webrtc-status", s_last_result);
        return -1;
    }

    taskENTER_CRITICAL(&s_creds_lock);
    zc_creds_t *evicted = s_creds[CREDS_KEEP - 1];
    for (int i = CREDS_KEEP - 1; i > 0; i--) s_creds[i] = s_creds[i - 1];
    s_creds[0] = creds;
    taskEXIT_CRITICAL(&s_creds_lock);
    creds_free(evicted);

    *pAccessKey       = creds->access_key;
    *pAccessKeyLen    = strlen(creds->access_key);
    *pSecretKey       = creds->secret_key;
    *pSecretKeyLen    = strlen(creds->secret_key);
    *pSessionToken    = creds->session_token;
    *pSessionTokenLen = strlen(creds->session_token);
    *pExpiration      = creds->expires_in;
    snprintf(s_last_result, sizeof(s_last_result), "ok (expire in %us)", (unsigned)creds->expires_in);
    /* Expiry only — never the key material. */
    ESP_LOGI(ZC_WEBRTC_TAG, "AWS credentials fetched (expire in %us)", (unsigned)creds->expires_in);
    return 0;
}
