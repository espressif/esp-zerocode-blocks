/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* behaviors/service_client: one endpoint row and its arguments → a
 * net_client request; its answer → the classify rules, then the row's typed
 * result. Nothing here knows any service. */
#include <errno.h>
#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <esp_console.h>
#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <nvs.h>
#include <nvs_flash.h>
#include "service_client_internal.h"

static const char *TAG = "service_client";

typedef struct {
    const service_def_t *def;
    uint16_t ep;
    void *test; /* svc_test_begin()'s, or NULL */
    service_fn_t cb;
    void *ctx;
} svc_call_t;

typedef struct {
    const service_def_t *def;
    uint16_t ep;
} svc_binding_t;

typedef struct {
    int http_status;
    float s;
    bool has;
} svc_wait_t;

static const service_def_t *s_defs[SERVICE_CLIENT_MAX];
static size_t s_n_defs;
static bool s_handler_ready;
/* Guards the durable endpoints' hooks. */
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;

/* ── building a request ───────────────────────────────────────────────── */

static bool unreserved(unsigned char c)
{
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '.' ||
           c == '_' || c == '~';
}

/* An argument as text: a string as given, anything else in decimal. */
static esp_err_t arg_text(const service_arg_t *a, const service_arg_value_t *v, char num[32], const char **text,
                          size_t *len)
{
    switch (a->type) {
    case SERVICE_STRING:
        if (v->s == NULL) return ESP_ERR_INVALID_ARG;
        *len = strlen(v->s);
        if (*len > a->max) return ESP_ERR_INVALID_SIZE;
        *text = v->s;
        return ESP_OK;
    case SERVICE_BOOL: snprintf(num, 32, "%s", v->b ? "true" : "false"); break;
    case SERVICE_U8: case SERVICE_U32: snprintf(num, 32, "%" PRIu32, v->u); break;
    case SERVICE_I64: snprintf(num, 32, "%" PRId64, v->l); break;
    case SERVICE_FLOAT:
        if (!isfinite(v->f)) return ESP_ERR_INVALID_ARG;
        snprintf(num, 32, "%.9g", (double)v->f);
        break;
    default: return ESP_ERR_INVALID_ARG;
    }
    *text = num;
    *len = strlen(num);
    return ESP_OK;
}

/* Every argument checked once, before anything is built. */
static esp_err_t check_args(const service_endpoint_t *ep, const service_arg_value_t *args)
{
    for (uint8_t i = 0; i < ep->n_args; i++) {
        char num[32];
        const char *t;
        size_t n;
        esp_err_t err = arg_text(&ep->args[i], &args[i], num, &t, &n);
        if (err != ESP_OK) return err;
    }
    return ESP_OK;
}

/* Whether text is a path segment of its own: an empty one, `.` and `..` name
 * another resource than the row's, and percent-encoding keeps them. */
static bool names_segment(const char *s, size_t n)
{
    return n > 0 && !(s[0] == '.' && (n == 1 || (n == 2 && s[1] == '.')));
}

/* The request a row and its arguments make; NULL with *err set. */
static char *svc_build_path(const service_endpoint_t *ep, const service_arg_value_t *args, esp_err_t *err)
{
    *err = check_args(ep, args);
    if (*err != ESP_OK) return NULL;
    size_t cap = strlen(ep->path) + 1;
    for (uint8_t i = 0; i < ep->n_args; i++) cap += ep->args[i].type == SERVICE_STRING ? 3u * ep->args[i].max : 32u;
    char *out = (char *)malloc(cap);
    if (out == NULL) {
        *err = ESP_ERR_NO_MEM;
        return NULL;
    }
    static const char hexd[] = "0123456789ABCDEF";
    size_t o = 0, seg = 0;
    bool seg_arg = false, query = false;
    for (const char *p = ep->path;;) {
        if (!query && (*p == '/' || *p == '?' || *p == 0)) {
            if (seg_arg && !names_segment(out + seg, o - seg)) {
                free(out);
                *err = ESP_ERR_INVALID_ARG;
                return NULL;
            }
            seg = o + 1;
            seg_arg = false;
            query = *p == '?';
        }
        if (*p == 0) break;
        char *e = NULL;
        unsigned long idx = *p == '{' ? strtoul(p + 1, &e, 10) : 0;
        if (*p != '{' || e == p + 1 || *e != '}' || idx >= ep->n_args) {
            out[o++] = *p++;
            continue;
        }
        p = e + 1;
        seg_arg = true;
        char num[32];
        const char *t;
        size_t n;
        arg_text(&ep->args[idx], &args[idx], num, &t, &n);
        for (size_t k = 0; k < n; k++) {
            unsigned char c = (unsigned char)t[k];
            if (unreserved(c)) {
                out[o++] = (char)c;
            } else {
                out[o++] = '%';
                out[o++] = hexd[c >> 4];
                out[o++] = hexd[c & 15];
            }
        }
    }
    out[o] = 0;
    return out;
}

static char *svc_build_body(const service_endpoint_t *ep, const service_arg_value_t *args, size_t *len, esp_err_t *err)
{
    *len = 0;
    *err = check_args(ep, args);
    if (*err != ESP_OK || ep->n_body == 0) return NULL;
    /* Measured first, so nothing is cut and nothing grows. */
    size_t cap = 3;
    for (int pass = 0; pass < 2; pass++) {
        char *out = pass ? (char *)malloc(cap) : NULL;
        if (pass && out == NULL) {
            *err = ESP_ERR_NO_MEM;
            return NULL;
        }
        size_t o = 0;
#define EMIT(s, n) do { if (out) memcpy(out + o, (s), (n)); o += (n); } while (0)
        EMIT("{", 1);
        for (uint8_t i = 0; i < ep->n_body; i++) {
            const service_body_t *b = &ep->body[i];
            if (i) EMIT(",", 1);
            EMIT("\"", 1);
            o += svc_json_escape(b->key, strlen(b->key), out ? out + o : NULL);
            EMIT("\":", 2);
            const service_arg_t *a = &ep->args[b->arg];
            char num[32];
            const char *t;
            size_t n;
            arg_text(a, &args[b->arg], num, &t, &n);
            if (a->type == SERVICE_STRING) {
                EMIT("\"", 1);
                o += svc_json_escape(t, n, out ? out + o : NULL);
                EMIT("\"", 1);
            } else {
                EMIT(t, n);
            }
        }
        EMIT("}", 1);
#undef EMIT
        if (!pass) {
            cap = o + 1;
            continue;
        }
        out[o] = 0;
        *len = o;
        return out;
    }
    return NULL;
}

/* ── answers ──────────────────────────────────────────────────────────── */

static bool rule_matches(const service_rule_t *ru, const net_client_response_t *r)
{
    if (ru->status_min && (r->status < ru->status_min || r->status > ru->status_max)) return false;
    return ru->body == NULL || (r->body && strstr(r->body, ru->body) != NULL);
}

static net_client_verdict_t svc_classify(const net_client_response_t *r, uint32_t *retry_after_s, void *ctx)
{
    const service_def_t *def = (const service_def_t *)ctx;
    for (size_t i = 0; i < def->n_rules; i++) {
        const service_rule_t *ru = &def->rules[i];
        if (!rule_matches(ru, r)) continue;
        *retry_after_s = ru->retry_after_s;
        if (ru->retry_after_path) {
            svc_wait_t v = { 0 };
            const service_extract_t f = { "retry_after", ru->retry_after_path, SERVICE_FLOAT,
                                          (uint16_t)offsetof(svc_wait_t, s), (uint16_t)offsetof(svc_wait_t, has), 0 };
            uint32_t found = 0;
            svc_json_extract(r->body, r->len, &f, 1, &v, &found);
            if (v.has && v.s > 0) *retry_after_s = v.s >= 86400 ? 86400 : (uint32_t)ceilf(v.s);
        }
        return ru->verdict;
    }
    return net_client_classify_default(r);
}

esp_err_t svc_outcome_err(const net_client_result_t *r)
{
    switch (r->outcome) {
    case NET_CLIENT_OK: return ESP_OK;
    case NET_CLIENT_REJECTED: return ESP_FAIL;
    case NET_CLIENT_NETWORK: return ESP_ERR_TIMEOUT;
    default: return ESP_ERR_INVALID_STATE;
    }
}

/* The row's result, zeroed, from a final outcome: the status, and for an
 * answer taken as hoped, the values read from it. */
static esp_err_t read_result(const service_endpoint_t *ep, const net_client_result_t *r, void *res)
{
    *(int *)res = r->http_status;
    esp_err_t err = svc_outcome_err(r);
    if (err != ESP_OK || ep->n_extract == 0) return err;
    uint32_t found = 0;
    svc_json_status_t st = svc_json_extract(r->body, r->body_len, ep->extract, ep->n_extract, res, &found);
    /* The reader stops once every field is seen, so a cut answer that held
     * them all reads as whole. */
    if (st == SVC_JSON_INCOMPLETE) return r->truncated ? ESP_ERR_INVALID_SIZE : ESP_ERR_INVALID_RESPONSE;
    return st == SVC_JSON_MALFORMED ? ESP_ERR_INVALID_RESPONSE : ESP_OK;
}

static void print_result(const service_def_t *def, const service_endpoint_t *ep, const net_client_result_t *r,
                         esp_err_t err, const void *res)
{
    printf("%s %s: %s, HTTP %d%s\n", def->id, ep->name, esp_err_to_name(err), r->http_status,
           r->truncated ? " (answer cut at its size cap)" : "");
    if (r->body_len) printf("%.*s\n", (int)r->body_len, r->body);
    if (err == ESP_ERR_NO_MEM || (err != ESP_OK && r->outcome != NET_CLIENT_OK)) return;
    for (uint8_t i = 0; i < ep->n_extract; i++) {
        const service_extract_t *f = &ep->extract[i];
        const char *v = (const char *)res + f->offset;
        bool has = *(const bool *)((const char *)res + f->has_offset);
        printf("  %s = ", f->name);
        switch (f->type) {
        case SERVICE_BOOL: printf("%s", *(const bool *)v ? "true" : "false"); break;
        case SERVICE_U8: printf("%u", (unsigned)*(const uint8_t *)v); break;
        case SERVICE_U32: printf("%" PRIu32, *(const uint32_t *)v); break;
        case SERVICE_I64: printf("%" PRId64, *(const int64_t *)v); break;
        case SERVICE_FLOAT: printf("%g", (double)*(const float *)v); break;
        case SERVICE_STRING: printf("\"%s\"", v); break;
        }
        printf("%s\n", has ? "" : "  (not in the answer)");
    }
}

static void deliver_final(const service_def_t *def, uint16_t epi, const net_client_result_t *r, bool test,
                          service_fn_t cb, void *ctx)
{
    const service_endpoint_t *ep = &def->endpoints[epi];
    void *res = calloc(1, ep->result_size);
    if (res == NULL) {
        /* The caller waits for this one call, so it gets the result every
         * endpoint has without memory: an empty one, no answer. */
        ESP_LOGE(TAG, "%s %s: answered %d, but no memory for the result", def->id, ep->name, r->http_status);
        if (test) print_result(def, ep, r, ESP_ERR_NO_MEM, ep->empty);
        else if (cb) ep->deliver(cb, ESP_ERR_NO_MEM, ep->empty, ctx);
        return;
    }
    esp_err_t err = read_result(ep, r, res);
    if (err == ESP_ERR_INVALID_RESPONSE || err == ESP_ERR_INVALID_SIZE) {
        ESP_LOGW(TAG, "%s %s: answered %d, but %s", def->id, ep->name, r->http_status,
                 err == ESP_ERR_INVALID_SIZE ? "the values were past its size cap" : "not as JSON");
    }
    if (test) print_result(def, ep, r, err, res);
    else if (cb) ep->deliver(cb, err, res, ctx);
    free(res);
}

static void on_call_result(const net_client_result_t *r, void *hctx)
{
    (void)hctx;
    svc_call_t *c = (svc_call_t *)r->arg;
    if (c == NULL) return;
    if (!r->final) {
        if (c->test) {
            printf("%s %s: %s, trying again in %" PRIu32 " s\n", c->def->id, c->def->endpoints[c->ep].name,
                   r->http_status ? "refused" : "no answer", r->retry_in_s);
        }
        return;
    }
    deliver_final(c->def, c->ep, r, c->test != NULL, c->cb, c->ctx);
    if (c->test) svc_test_done(c->test);
    free(c);
}

static void on_durable_result(const net_client_result_t *r, void *hctx)
{
    const svc_binding_t *b = (const svc_binding_t *)hctx;
    if (!r->final) return;
    taskENTER_CRITICAL(&s_mux);
    service_hook_t h = *b->def->endpoints[b->ep].hook;
    taskEXIT_CRITICAL(&s_mux);
    if (r->outcome != NET_CLIENT_OK) {
        ESP_LOGW(TAG, "%s %s: not delivered (%s, HTTP %d)", b->def->id, b->def->endpoints[b->ep].name,
                 esp_err_to_name(svc_outcome_err(r)), r->http_status);
    }
    if (h.cb) deliver_final(b->def, b->ep, r, false, h.cb, h.ctx);
}

/* ── credentials ──────────────────────────────────────────────────────── */

static esp_err_t read_str(nvs_handle_t h, const char *key, char *out, size_t cap)
{
    size_t n = cap;
    esp_err_t err = nvs_get_str(h, key, out, &n);
    if (err == ESP_OK && out[0] == 0) err = ESP_ERR_NOT_FOUND;
    if (err != ESP_OK) out[0] = 0;
    return err == ESP_ERR_NVS_INVALID_LENGTH ? ESP_ERR_INVALID_SIZE : err;
}

esp_err_t svc_secret(const char *ns, const char *key, char *out, size_t cap)
{
    nvs_handle_t h;
    out[0] = 0;
    if (ns == NULL) return ESP_ERR_NOT_FOUND;
    if (nvs_open(ns, NVS_READONLY, &h) == ESP_OK) {
        esp_err_t err = read_str(h, key, out, cap);
        nvs_close(h);
        if (err == ESP_OK || err == ESP_ERR_INVALID_SIZE) return err;
    }
    esp_err_t err = nvs_flash_init_partition("fctry");
    if ((err == ESP_OK || err == ESP_ERR_INVALID_STATE) &&
        nvs_open_from_partition("fctry", ns, NVS_READONLY, &h) == ESP_OK) {
        err = read_str(h, key, out, cap);
        nvs_close(h);
        if (err == ESP_OK || err == ESP_ERR_INVALID_SIZE) return err;
    }
    return ESP_ERR_NOT_FOUND;
}

/* The secret part of a URL: what follows cut_after (all of it when the value
 * does not hold it), with no query or fragment, slashes trimmed; only
 * characters a path may hold unescaped and no empty, . or .. segment, so
 * nothing in it can change the host or climb out of base_url. */
static bool url_secret_part(const char *v, const char *cut_after, char *out, size_t cap)
{
    if (cut_after && cut_after[0]) {
        const char *at = strstr(v, cut_after);
        if (at) v = at + strlen(cut_after);
    }
    while (*v == '/') v++;
    size_t n = strcspn(v, "?#");
    while (n && v[n - 1] == '/') n--;
    if (n == 0 || n >= cap) return false;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)v[i];
        if (!unreserved(c) && c != '/') return false;
    }
    for (size_t i = 0; i < n;) {
        size_t k = 0;
        while (i + k < n && v[i + k] != '/') k++;
        if (!names_segment(v + i, k)) return false;
        i += k + 1;
    }
    memcpy(out, v, n);
    out[n] = 0;
    return true;
}

/* What a credential adds to the URL after the host, percent-encoded. */
static size_t url_added(const service_auth_t *au, const char *value)
{
    if (au->type == SERVICE_AUTH_HEADER) return 0;
    if (au->type == SERVICE_AUTH_URL_SECRET) return strlen(value);
    size_t n = strlen(au->name) + 2; /* & or ?, and = */
    for (const char *c = value; *c; c++) n += unreserved((unsigned char)*c) ? 1 : 3;
    return n;
}

/* Whether the word before a credential is one: letters, then at most one
 * space, within its share of svc_auth's buffer. */
static bool prefix_ok(const char *p)
{
    if (p == NULL) return true;
    size_t n = 0;
    while ((p[n] >= 'A' && p[n] <= 'Z') || (p[n] >= 'a' && p[n] <= 'z')) n++;
    if (n == 0) return false;
    if (p[n] == ' ') n++;
    return p[n] == 0 && n <= SERVICE_CLIENT_PREFIX_MAX;
}

static esp_err_t svc_auth(net_client_auth_t *a, void *ctx)
{
    const service_def_t *def = (const service_def_t *)ctx;
    const service_auth_t *au = &def->auth;
    if (au->type == SERVICE_AUTH_NONE || net_client_fixture_mode()) return ESP_OK;
    char *secret = (char *)calloc(1, SERVICE_CLIENT_SECRET_MAX);
    const size_t cap = SERVICE_CLIENT_SECRET_MAX + SERVICE_CLIENT_PREFIX_MAX;
    char *value = (char *)calloc(1, cap);
    esp_err_t err = secret && value ? svc_secret(def->ns, au->key, secret, SERVICE_CLIENT_SECRET_MAX) : ESP_ERR_NO_MEM;
    if (err == ESP_ERR_INVALID_SIZE) {
        ESP_LOGW(TAG, "%s: %s is over %d bytes - set it again", def->id, au->key, SERVICE_CLIENT_SECRET_MAX - 1);
        err = ESP_ERR_INVALID_STATE;
    } else if (err != ESP_OK && err != ESP_ERR_NO_MEM) {
        ESP_LOGW(TAG, "%s: %s is not set (device data %s/%s, or svc-set %s %s <value>)", def->id, au->key, def->ns,
                 au->key, def->id, au->key);
        err = ESP_ERR_INVALID_STATE;
    }
    for (const char *c = secret; err == ESP_OK && *c; c++) {
        if ((unsigned char)*c < 0x20 || *c == 0x7f) {
            ESP_LOGW(TAG, "%s: %s holds a control character - set it again", def->id, au->key);
            err = ESP_ERR_INVALID_STATE;
        }
    }
    if (err == ESP_OK && au->type == SERVICE_AUTH_URL_SECRET) {
        value[0] = '/';
        if (!url_secret_part(secret, au->cut_after, value + 1, cap - 1)) {
            ESP_LOGW(TAG, "%s: %s is not in the form expected (%s<secret>) - set it again", def->id, au->key,
                     au->cut_after ? au->cut_after : "");
            err = ESP_ERR_INVALID_STATE;
        }
    } else if (err == ESP_OK) {
        /* Whole or not at all: part of a credential is never sent. */
        size_t np = au->prefix ? strlen(au->prefix) : 0, ns = strlen(secret);
        if (np + ns + 1 > cap) {
            ESP_LOGW(TAG, "%s: %s is too long to send - set it again", def->id, au->key);
            err = ESP_ERR_INVALID_STATE;
        } else {
            if (np) memcpy(value, au->prefix, np);
            memcpy(value + np, secret, ns + 1);
        }
    }
    /* net_client drops a request whose URL is over its limit; one whose
     * credential alone is at fault waits for a new one instead. */
    if (err == ESP_OK && url_added(au, value) > def->url_room) {
        ESP_LOGW(TAG, "%s: %s is too long for a URL (it takes %u bytes, %u are left) - set it again", def->id, au->key,
                 (unsigned)url_added(au, value), (unsigned)def->url_room);
        err = ESP_ERR_INVALID_STATE;
    }
    if (err == ESP_OK) {
        err = au->type == SERVICE_AUTH_URL_SECRET ? net_client_auth_path_prefix(a, value)
              : au->type == SERVICE_AUTH_HEADER   ? net_client_auth_header(a, au->name, value)
                                                  : net_client_auth_query(a, au->name, value);
    }
    free(secret);
    free(value);
    return err;
}

/* ── console ──────────────────────────────────────────────────────────── */

static int set_cmd(int argc, char **argv)
{
    const service_def_t *def = NULL;
    for (size_t i = 0; argc >= 3 && i < s_n_defs; i++) {
        if (strcmp(s_defs[i]->id, argv[1]) == 0) def = s_defs[i];
    }
    bool known = false;
    for (size_t i = 0; def && i < def->n_keys; i++) known = known || strcmp(def->keys[i], argv[2]) == 0;
    if (argc < 3 || argc > 4 || !known) {
        printf("usage: svc-set <service> <setting> [value]   (no value clears it)\n");
        for (size_t i = 0; i < s_n_defs; i++) {
            printf("  %s:", s_defs[i]->id);
            for (size_t k = 0; k < s_defs[i]->n_keys; k++) printf(" %s", s_defs[i]->keys[k]);
            printf("%s\n", s_defs[i]->n_keys ? "" : " (nothing to set)");
        }
        return 1;
    }
    if (argc == 4 && def->auth.type == SERVICE_AUTH_URL_SECRET && strcmp(argv[2], def->auth.key) == 0 &&
        strstr(argv[3], "://") && strncmp(argv[3], "https://", 8) != 0) {
        printf("svc-set: %s must be an https:// URL - not stored\n", argv[2]);
        return 1;
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open(def->ns, NVS_READWRITE, &h);
    if (err == ESP_OK) {
        err = argc == 4 ? nvs_set_str(h, argv[2], argv[3]) : nvs_erase_key(h, argv[2]);
        if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
        if (err == ESP_OK) err = nvs_commit(h);
        nvs_close(h);
    }
    if (err != ESP_OK) {
        printf("svc-set: %s\n", esp_err_to_name(err));
        return 1;
    }
    net_client_kick(def->state->dest);
    printf("%s %s %s\n", def->id, argv[2], argc == 4 ? "set (kept until a factory reset)" : "cleared: device data applies");
    return 0;
}

esp_err_t service_client_add_command(const char *name, const char *help, int (*fn)(int argc, char **argv))
{
    esp_console_cmd_t c;
    memset(&c, 0, sizeof(c));
    c.command = name;
    c.help = help;
    c.func = fn;
    esp_err_t err = esp_console_cmd_register(&c);
    if (err != ESP_OK) ESP_LOGW(TAG, "console command %s: %s", name, esp_err_to_name(err));
    return err;
}

/* ── registration and calls ───────────────────────────────────────────── */

esp_err_t service_client_init(void)
{
    if (s_handler_ready) return ESP_OK;
    net_client_handler_cfg_t h = { .id = SERVICE_CLIENT_HANDLER, .on_result = on_call_result };
    esp_err_t err = net_client_handler_register(&h);
    if (err != ESP_OK) return err;
    s_handler_ready = true;
    service_client_add_command("svc-set", "Set a service's setting, overriding device data: svc-set <service> <setting> [value]",
                               &set_cmd);
    return ESP_OK;
}

esp_err_t service_client_register(const service_def_t *def)
{
    if (def == NULL || def->state == NULL) return ESP_ERR_INVALID_ARG;
    if (def->state->ready) return ESP_OK;
    if (!prefix_ok(def->auth.prefix)) return ESP_ERR_INVALID_ARG;
    for (size_t i = 0; i < def->n_endpoints; i++) {
        const service_endpoint_t *ep = &def->endpoints[i];
        if (ep->empty == NULL || ep->deliver == NULL || ep->result_size < sizeof(int) ||
            ep->n_args > SERVICE_CLIENT_ARGS_MAX || ep->n_extract > SERVICE_CLIENT_EXTRACT_MAX) {
            return ESP_ERR_INVALID_ARG;
        }
    }
    esp_err_t err = service_client_init();
    if (err != ESP_OK) return err;
    if (s_n_defs >= SERVICE_CLIENT_MAX) return ESP_ERR_NO_MEM;
    net_client_dest_cfg_t cfg = {
        .id = def->id,
        .base_url = def->base_url,
        .min_interval_ms = def->min_interval_ms,
        .stop_retry_s = def->stop_retry_s,
        .headers = def->headers,
        .n_headers = def->n_headers,
        .auth = def->auth.type == SERVICE_AUTH_NONE ? NULL : svc_auth,
        .auth_ctx = (void *)def,
        .classify = svc_classify,
        .classify_ctx = (void *)def,
        .fixtures = def->fixtures,
        .n_fixtures = def->n_fixtures,
    };
    err = net_client_register(&cfg, &def->state->dest);
    if (err != ESP_OK) return err;
    for (size_t i = 0; i < def->n_endpoints; i++) {
        const service_endpoint_t *ep = &def->endpoints[i];
        if (!ep->durable) continue;
        if (ep->hook == NULL) return ESP_ERR_INVALID_ARG;
        svc_binding_t *b = (svc_binding_t *)malloc(sizeof(*b));
        if (b == NULL) return ESP_ERR_NO_MEM;
        b->def = def;
        b->ep = (uint16_t)i;
        net_client_handler_cfg_t h = { .id = ep->handler, .on_result = on_durable_result, .ctx = b };
        err = net_client_handler_register(&h);
        if (err != ESP_OK) {
            free(b);
            return err;
        }
    }
    s_defs[s_n_defs++] = def;
    def->state->ready = true;
    return ESP_OK;
}

static esp_err_t submit(const service_def_t *def, size_t epi, const service_arg_value_t *args, bool test,
                        service_fn_t cb, void *ctx)
{
    if (def == NULL || epi >= def->n_endpoints) return ESP_ERR_INVALID_ARG;
    if (def->state == NULL || !def->state->ready) return ESP_ERR_INVALID_STATE;
    const service_endpoint_t *ep = &def->endpoints[epi];
    bool durable = ep->durable && !test;
    esp_err_t err;
    char *path = svc_build_path(ep, args, &err);
    if (path == NULL) return err;
    size_t body_len = 0;
    char *body = svc_build_body(ep, args, &body_len, &err);
    if (err != ESP_OK) {
        free(path);
        return err;
    }
    svc_call_t *c = NULL;
    if (!durable && (cb || test)) {
        c = (svc_call_t *)calloc(1, sizeof(*c));
        if (c == NULL) {
            free(path);
            free(body);
            return ESP_ERR_NO_MEM;
        }
        *c = (svc_call_t){ .def = def, .ep = (uint16_t)epi, .test = test ? svc_test_begin() : NULL, .cb = cb, .ctx = ctx };
    }
    net_client_request_t q = {
        .dest = def->state->dest,
        .method = ep->method,
        .path = path,
        .body = body,
        .body_len = body_len,
        .content_type = body ? "application/json" : NULL,
        /* Two reads of one path are one: the newer replaces a waiting one. */
        .key = ep->method == NET_CLIENT_GET && !ep->durable && !test ? path : NULL,
        .durable = durable,
        .once = test,
        .handler = durable ? ep->handler : SERVICE_CLIENT_HANDLER,
        .arg = c,
        .resp_max = ep->resp_max,
    };
    err = net_client_submit(&q);
    free(path);
    free(body);
    if (err != ESP_OK) free(c);
    return err;
}

esp_err_t service_client_call(const service_def_t *def, size_t ep, const service_arg_value_t *args, service_fn_t cb,
                              void *ctx)
{
    return submit(def, ep, args, false, cb, ctx);
}

void service_client_on_result(const service_def_t *def, size_t ep, service_fn_t cb, void *ctx)
{
    if (def == NULL || ep >= def->n_endpoints || def->endpoints[ep].hook == NULL) return;
    taskENTER_CRITICAL(&s_mux);
    *def->endpoints[ep].hook = (service_hook_t){ .cb = cb, .ctx = ctx };
    taskEXIT_CRITICAL(&s_mux);
}

/* s as a decimal integer in lo..hi, all of it. */
static bool parse_int(const char *s, long long lo, long long hi, long long *out)
{
    char *e = NULL;
    if (!(*s == '-' || (*s >= '0' && *s <= '9'))) return false;
    errno = 0;
    *out = strtoll(s, &e, 10);
    return errno == 0 && e != s && *e == 0 && *out >= lo && *out <= hi;
}

static bool parse_arg(const service_arg_t *a, const char *s, service_arg_value_t *v)
{
    long long n = 0;
    switch (a->type) {
    case SERVICE_STRING: v->s = s; return true;
    case SERVICE_BOOL:
        v->b = strcmp(s, "true") == 0 || strcmp(s, "1") == 0;
        return v->b || strcmp(s, "false") == 0 || strcmp(s, "0") == 0;
    case SERVICE_FLOAT: {
        char *e = NULL;
        v->f = strtof(s, &e);
        return e != s && *e == 0 && isfinite(v->f);
    }
    case SERVICE_I64:
        if (!parse_int(s, INT64_MIN, INT64_MAX, &n)) return false;
        v->l = n;
        return true;
    default:
        if (!parse_int(s, 0, a->type == SERVICE_U8 ? UINT8_MAX : UINT32_MAX, &n)) return false;
        v->u = (uint32_t)n;
        return true;
    }
}

static uintptr_t s_test_last, s_test_waiting; /* only the console task begins one */

void *svc_test_begin(void)
{
    __atomic_store_n(&s_test_waiting, ++s_test_last, __ATOMIC_RELEASE);
    return (void *)s_test_last;
}

void svc_test_done(void *test)
{
    uintptr_t mine = (uintptr_t)test;
    __atomic_compare_exchange_n(&s_test_waiting, &mine, 0, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
}

void svc_test_wait(const char *cmd)
{
    for (int i = 0; i < SVC_TEST_WAIT_S * 10; i++) {
        if (__atomic_load_n(&s_test_waiting, __ATOMIC_ACQUIRE) == 0) return;
        if (i == 0) printf("%s: queued, to be tried once\n", cmd);
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    printf("%s: no answer in %d s, still queued: %s. The answer is printed when it comes.\n", cmd, SVC_TEST_WAIT_S,
           net_client_network_up() ? "it waits behind an earlier request, for the service's rate limit, or for a "
                                     "setting the log names" : "there is no network");
}

int service_client_test_cmd(const service_def_t *def, size_t epi, int argc, char **argv)
{
    const service_endpoint_t *ep = &def->endpoints[epi];
    if (argc != 1 + ep->n_args) {
        printf("usage: %s", argv[0]);
        for (uint8_t i = 0; i < ep->n_args; i++) printf(" <%s>", ep->args[i].name);
        printf("\n");
        return 1;
    }
    service_arg_value_t args[SERVICE_CLIENT_ARGS_MAX];
    for (uint8_t i = 0; i < ep->n_args; i++) {
        if (!parse_arg(&ep->args[i], argv[1 + i], &args[i])) {
            printf("%s: %s is not a valid %s\n", argv[0], argv[1 + i], ep->args[i].name);
            return 1;
        }
    }
    esp_err_t err = submit(def, epi, args, true, NULL, NULL);
    if (err != ESP_OK) {
        printf("%s: %s\n", argv[0], esp_err_to_name(err));
        return 1;
    }
    svc_test_wait(argv[0]);
    return 0;
}
