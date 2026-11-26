/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The device's AWS identity and its Wi-Fi (app_webrtc_stream.h).
 *
 * The identity is device data (block.yml device_data:): the platform writes it
 * into the fctry partition, namespace "zc_webrtc", when it flashes the device,
 * and this file reads it once, at start. Nothing on the device changes it — a
 * new identity is a reflash with device data. Wi-Fi is the console's, through
 * app_webrtc_set_wifi — the aws_iot framework's shape.
 */

#include "zc_webrtc_internal.h"
#include "app_webrtc_stream.h"

#include <stdlib.h>
#include <string.h>

#include <esp_log.h>
#include <esp_wifi.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <mbedtls/pk.h>
#include <mbedtls/platform_util.h>
#include <mbedtls/x509_crt.h>
#include <nvs.h>
#include <nvs_flash.h>
#include <sdkconfig.h>

static const char *FCTRY_PART = "fctry";
static const char *NVS_NS = "zc_webrtc";

char  g_zc_webrtc_endpoint[128];
char  g_zc_webrtc_thing[128];
char  g_zc_webrtc_role_alias[128];
char  g_zc_webrtc_region[32];
char  g_zc_webrtc_channel[256];
char *g_zc_webrtc_cert = NULL;
char *g_zc_webrtc_key = NULL;

/* Created at static initialisation, so app_webrtc_configured() works from any
 * slot, before the framework starts. */
static StaticSemaphore_t s_lock_buf;
static SemaphoreHandle_t s_lock = xSemaphoreCreateMutexStatic(&s_lock_buf);

void zc_webrtc_cfg_lock(void)   { xSemaphoreTake(s_lock, portMAX_DELAY); }
void zc_webrtc_cfg_unlock(void) { xSemaphoreGive(s_lock); }

bool zc_webrtc_owns_wifi(void)
{
#if CONFIG_APP_WEBRTC_NETWORK_EXTERNAL
    return false;
#else
    return true;
#endif
}

/* ── The identity, from fctry ────────────────────────────────────────── */

/* Does this text parse as what it claims to be? Cheap next to a failed TLS
 * handshake, and it names the bad file in the log instead. */
static bool pem_parses(const char *tag, const char *pem, size_t len)
{
    int rc;
    if (strcmp(tag, "key") == 0) {
        mbedtls_pk_context pk;
        mbedtls_pk_init(&pk);
        rc = mbedtls_pk_parse_key(&pk, (const unsigned char *)pem, len, NULL, 0);
        mbedtls_pk_free(&pk);
    } else {
        mbedtls_x509_crt crt;
        mbedtls_x509_crt_init(&crt);
        rc = mbedtls_x509_crt_parse(&crt, (const unsigned char *)pem, len);
        mbedtls_x509_crt_free(&crt);
    }
    if (rc != 0) {
        /* Code only: CONFIG_MBEDTLS_ERROR_STRINGS is off in most builds, so
         * mbedtls_strerror would just print "UNKNOWN ERROR CODE". */
        ESP_LOGW(ZC_WEBRTC_TAG, "flashed %s does not parse (-0x%04x) — ignored", tag, (unsigned)-rc);
    }
    return rc == 0;
}

/* A PEM as a NUL-terminated string (esp_http_client takes it so), or NULL when
 * absent or unparseable. Written at flash time it is the file's bytes with no
 * NUL. */
static char *load_pem(nvs_handle_t h, const char *key)
{
    size_t n = 0;
    if (nvs_get_blob(h, key, NULL, &n) != ESP_OK || n == 0) return NULL;
    char *b = (char *)malloc(n + 1);
    if (b == NULL) return NULL;
    if (nvs_get_blob(h, key, b, &n) != ESP_OK) {
        free(b);
        return NULL;
    }
    if (b[n - 1] != '\0') b[n++] = '\0';
    if (!pem_parses(key, b, n)) {
        mbedtls_platform_zeroize(b, n);
        free(b);
        return NULL;
    }
    return b;
}

static void load_str(nvs_handle_t h, const char *key, char *buf, size_t cap)
{
    size_t n = cap;
    if (nvs_get_str(h, key, buf, &n) == ESP_ERR_NVS_INVALID_LENGTH) {
        ESP_LOGW(ZC_WEBRTC_TAG, "flashed %s is longer than %u bytes — ignored", key, (unsigned)cap - 1);
    }
}

static void load_identity(void)
{
    /* Already initialised by another framework that also reads fctry: ESP_OK. */
    esp_err_t err = nvs_flash_init_partition(FCTRY_PART);
    if (err != ESP_OK) {
        /* Never erased here: it is the device's factory data, not ours. */
        if (err != ESP_ERR_NOT_FOUND) {
            ESP_LOGW(ZC_WEBRTC_TAG, "fctry partition unreadable (%s)", esp_err_to_name(err));
        }
        return;
    }
    nvs_handle_t h;
    if (nvs_open_from_partition(FCTRY_PART, NVS_NS, NVS_READONLY, &h) != ESP_OK) return;
    load_str(h, "endpoint", g_zc_webrtc_endpoint, sizeof(g_zc_webrtc_endpoint));
    load_str(h, "thing", g_zc_webrtc_thing, sizeof(g_zc_webrtc_thing));
    load_str(h, "role_alias", g_zc_webrtc_role_alias, sizeof(g_zc_webrtc_role_alias));
    load_str(h, "region", g_zc_webrtc_region, sizeof(g_zc_webrtc_region));
    load_str(h, "channel", g_zc_webrtc_channel, sizeof(g_zc_webrtc_channel));
    g_zc_webrtc_cert = load_pem(h, "cert");
    g_zc_webrtc_key = load_pem(h, "key");
    nvs_close(h);
}

void zc_webrtc_config_init(void)
{
    static bool loaded = false;
    if (loaded) return;
    loaded = true;
    load_identity();
}

bool app_webrtc_configured(void)
{
    zc_webrtc_cfg_lock();
    bool ok = g_zc_webrtc_endpoint[0] && g_zc_webrtc_thing[0] && g_zc_webrtc_role_alias[0] &&
              g_zc_webrtc_cert != NULL && g_zc_webrtc_key != NULL;
    zc_webrtc_cfg_unlock();
    return ok;
}

/* ── Wi-Fi ───────────────────────────────────────────────────────────── */

esp_err_t app_webrtc_set_wifi(const char *ssid, const char *password)
{
    if (!zc_webrtc_owns_wifi()) return ESP_ERR_NOT_SUPPORTED;
    if (ssid == NULL || ssid[0] == '\0') return ESP_ERR_INVALID_ARG;
    if (password == NULL) password = "";
    wifi_config_t cfg = {};
    if (strlen(ssid) >= sizeof(cfg.sta.ssid) || strlen(password) >= sizeof(cfg.sta.password)) {
        return ESP_ERR_INVALID_SIZE;
    }
    strlcpy((char *)cfg.sta.ssid, ssid, sizeof(cfg.sta.ssid));
    strlcpy((char *)cfg.sta.password, password, sizeof(cfg.sta.password));
    cfg.sta.pmf_cfg.capable = true;
    /* The driver keeps it in its own NVS (WIFI_STORAGE_FLASH, the default), which
     * is where app_wifi_prov looks at boot — one store, not two. */
    esp_wifi_disconnect();
    esp_err_t err = esp_wifi_set_config(WIFI_IF_STA, &cfg);
    if (err != ESP_OK) return err;
    /* Best effort: the disconnect above may already have started a reconnect
     * (app_wifi_prov's handler), which then joins the saved network itself. */
    esp_wifi_connect();
    return ESP_OK;
}

/* ── Derived values ──────────────────────────────────────────────────── */

void zc_webrtc_effective_channel(char *out, size_t len)
{
    zc_webrtc_cfg_lock();
    strlcpy(out, g_zc_webrtc_channel[0] ? g_zc_webrtc_channel : g_zc_webrtc_thing, len);
    zc_webrtc_cfg_unlock();
}

/* <id>.credentials.iot.<region>.amazonaws.com → <region>. */
static bool region_from_endpoint(const char *host, char *out, size_t len)
{
    const char *p = strstr(host, ".iot.");
    if (p == NULL) return false;
    p += 5;
    const char *end = strchr(p, '.');
    if (end == NULL || (size_t)(end - p) >= len || end == p) return false;
    memcpy(out, p, end - p);
    out[end - p] = '\0';
    return true;
}

void zc_webrtc_effective_region(char *out, size_t len)
{
    zc_webrtc_cfg_lock();
    if (g_zc_webrtc_region[0]) {
        strlcpy(out, g_zc_webrtc_region, len);
    } else if (!region_from_endpoint(g_zc_webrtc_endpoint, out, len)) {
        strlcpy(out, CONFIG_AWS_DEFAULT_REGION, len);
    }
    zc_webrtc_cfg_unlock();
}
