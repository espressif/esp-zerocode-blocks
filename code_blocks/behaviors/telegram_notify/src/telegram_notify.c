/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* behaviors/telegram_notify on net_client: settings, the Telegram side of each
 * request, replies, the product's API and the console. What runs on a
 * request's behalf runs on the net_client task. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <esp_console.h>
#include <esp_log.h>
#include <esp_timer.h>
#include <json_parser.h>
#include <nvs.h>
#include <nvs_flash.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include "app_config.h"
#include "net_client.h"
#include "telegram_notify.h"

static const char *TAG = "telegram";

#define TG_DEST        "telegram"
#define TG_H_MSG       "tg.msg"
#define TG_H_POLL      "tg.poll"
#define TG_H_LEARN     "tg.learn"
#define TG_QCAP        32
#define TG_RESP_MAX    4096
#define TG_CONTENT_TYPE "application/x-www-form-urlencoded"
#define TG_TOKEN_MAX   100
#define TG_LAST_MAX    80
#define TG_NS "zc_tg"
#define TG_OLD_NS "zc_tg_q"
#define TG_POLL_BACKOFF_MIN_MS 5000
#define TG_NEWEST "/getUpdates?offset=-1&limit=1&timeout=0"

/* The newest update (offset -1) or the next one; found = false when none. */
typedef struct {
    bool found;
    int64_t update_id;
    bool is_message;
    int64_t chat;
    char *text; /* malloc'd, may be NULL */
} tg_update_t;

static telegram_notify_cfg_t s_cfg;
static SemaphoreHandle_t s_tg_lock;
static esp_timer_handle_t s_rearm;
static net_client_dest_t s_tg_dest;
/* Under tg_lock: the console and the product's tasks change them. */
static char s_tg_token[TG_TOKEN_MAX];
static int64_t s_tg_chat;
static bool s_tg_have_chat;
static char s_tg_last[TG_LAST_MAX] = "nothing sent yet";
static telegram_notify_reply_cb_t s_tg_reply_cb;
static void *s_tg_reply_ctx;
/* Only the net_client task touches these. */
static int64_t s_offset;  /* where replies have been read up to */
static bool s_skipped;    /* the backlog, by the first poll of this boot */
static bool s_is_skip;    /* the poll in flight is that first one */
static uint32_t s_poll_backoff_ms;

/* Before init (telegram_notify_on_reply from an earlier init) only one task
 * runs, and there is no lock yet. */
static void tg_lock(void)
{
    if (s_tg_lock) xSemaphoreTake(s_tg_lock, portMAX_DELAY);
}

static void tg_unlock(void)
{
    if (s_tg_lock) xSemaphoreGive(s_tg_lock);
}

/* ── settings ─────────────────────────────────────────────────────────── */

static void tg_i64_str(int64_t v, char *out, size_t cap)
{
    /* newlib-nano printf has no 64-bit conversions. */
    char tmp[24];
    int i = 0;
    bool neg = v < 0;
    uint64_t u = neg ? (uint64_t)(-(v + 1)) + 1 : (uint64_t)v;
    do {
        tmp[i++] = (char)('0' + (int)(u % 10));
        u /= 10;
    } while (u != 0 && i < (int)sizeof(tmp));
    size_t o = 0;
    if (neg && o + 1 < cap) out[o++] = '-';
    while (i > 0 && o + 1 < cap) out[o++] = tmp[--i];
    out[o] = 0;
}

static bool tg_parse_i64(const char *s, int64_t *out)
{
    if (s == NULL || s[0] == 0) return false;
    char *end = NULL;
    long long v = strtoll(s, &end, 10);
    if (end == s || *end != 0) return false;
    *out = (int64_t)v;
    return true;
}

static void tg_save_i64(const char *key, int64_t v)
{
    nvs_handle_t h;
    if (nvs_open(TG_NS, NVS_READWRITE, &h) != ESP_OK) return;
    if (nvs_set_i64(h, key, v) == ESP_OK) nvs_commit(h);
    nvs_close(h);
}

/* Device data first (fctry); console values override it. */
static void tg_load_settings(void)
{
    char token[TG_TOKEN_MAX] = { 0 };
    char chat_s[24] = { 0 };
    nvs_handle_t h;
    esp_err_t err = nvs_flash_init_partition("fctry");
    if ((err == ESP_OK || err == ESP_ERR_INVALID_STATE) &&
        nvs_open_from_partition("fctry", "zc_tg", NVS_READONLY, &h) == ESP_OK) {
        size_t n = sizeof(token);
        if (nvs_get_str(h, "token", token, &n) != ESP_OK) token[0] = 0;
        n = sizeof(chat_s);
        if (nvs_get_str(h, "chat", chat_s, &n) != ESP_OK) chat_s[0] = 0;
        nvs_close(h);
    }
    tg_lock();
    if (token[0]) snprintf(s_tg_token, sizeof(s_tg_token), "%s", token);
    if (chat_s[0] && tg_parse_i64(chat_s, &s_tg_chat)) s_tg_have_chat = true;
    tg_unlock();
    if (nvs_open(TG_NS, NVS_READONLY, &h) != ESP_OK) return;
    char tok[TG_TOKEN_MAX] = { 0 };
    size_t n = sizeof(tok);
    int64_t chat = 0, offset = 0;
    bool have_tok = nvs_get_str(h, "token", tok, &n) == ESP_OK && tok[0] != 0;
    bool have_chat = nvs_get_i64(h, "chat", &chat) == ESP_OK;
    if (nvs_get_i64(h, "offset", &offset) == ESP_OK) s_offset = offset;
    nvs_close(h);
    tg_lock();
    if (have_tok) snprintf(s_tg_token, sizeof(s_tg_token), "%s", tok);
    if (have_chat) {
        s_tg_chat = chat;
        s_tg_have_chat = true;
    }
    tg_unlock();
}

static bool tg_get_chat(int64_t *chat)
{
    tg_lock();
    bool have = s_tg_have_chat;
    *chat = s_tg_chat;
    tg_unlock();
    return have;
}

static esp_err_t tg_set_chat(int64_t chat)
{
    tg_lock();
    s_tg_chat = chat;
    s_tg_have_chat = true;
    tg_unlock();
    tg_save_i64("chat", chat);
    if (s_tg_dest) net_client_kick(s_tg_dest);
    return ESP_OK;
}

static bool tg_have_token(void)
{
    tg_lock();
    bool have = s_tg_token[0] != 0;
    tg_unlock();
    return have;
}

static esp_err_t tg_set_token(const char *token)
{
    if (token == NULL || strchr(token, ':') == NULL || strlen(token) >= TG_TOKEN_MAX) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open(TG_NS, NVS_READWRITE, &h);
    if (err == ESP_OK) {
        err = nvs_set_str(h, "token", token);
        if (err == ESP_OK) err = nvs_commit(h);
        nvs_close(h);
    }
    if (err != ESP_OK) return err;
    tg_lock();
    snprintf(s_tg_token, sizeof(s_tg_token), "%s", token);
    tg_unlock();
    if (s_tg_dest) net_client_kick(s_tg_dest);
    return ESP_OK;
}

static void tg_put_offset(int64_t next)
{
    if (next == s_offset) return;
    s_offset = next;
    if (!net_client_fixture_mode()) tg_save_i64("offset", next);
}

/* Past an update read in order: never back. */
static void tg_set_offset(int64_t next)
{
    if (next > s_offset) tg_put_offset(next);
}

/* Past the NEWEST update the bot has (the skip at boot, tg-learn): down as
 * well as up. Update ids are per bot and Telegram restarts them at random
 * after a quiet week, so the stored offset can be above every id the bot will
 * give again; kept there, no reply would ever be read. */
static void tg_set_offset_newest(int64_t next)
{
    tg_put_offset(next);
}

/* The last outcome, for tg-status: written on the net_client task, read by
 * the console. */
static void tg_set_last(const char *text, bool log)
{
    tg_lock();
    snprintf(s_tg_last, sizeof(s_tg_last), "%s", text);
    tg_unlock();
    if (log) ESP_LOGW(TAG, "telegram: %s", text);
}

static void tg_get_last(char *out, size_t cap)
{
    tg_lock();
    snprintf(out, cap, "%s", s_tg_last);
    tg_unlock();
}

static bool tg_listening(void)
{
    tg_lock();
    bool on = s_tg_reply_cb != NULL;
    tg_unlock();
    return on;
}

/* ── the queue an earlier firmware kept ───────────────────────────────── */

/* The earlier firmware's index, as it wrote it: the order and keys of the
 * waiting messages, whose texts are the strings m<slot>, slot 0..TG_QCAP. */
typedef struct {
    uint8_t n;
    uint8_t slot[TG_QCAP];
    char key[TG_QCAP][16];
} tg_old_index_t;

static void tg_old_name(int slot, char *out, size_t cap)
{
    snprintf(out, cap, "m%d", slot);
}

/* The pending messages an earlier firmware kept in NVS (namespace zc_tg_q: an
 * index blob and one string per text) are sent from there: each is queued in
 * RAM with its place as `arg`, its text is read when it is sent and erased
 * once the request is final. Run once, before net_client starts. */
static void tg_old_submit(net_client_dest_t d)
{
    nvs_handle_t h;
    /* Read-only first: opening for writing would create the namespace. */
    if (nvs_open(TG_OLD_NS, NVS_READONLY, &h) != ESP_OK) return;
    tg_old_index_t q;
    size_t len = sizeof(q);
    bool listed = nvs_get_blob(h, "idx", &q, &len) == ESP_OK && len == sizeof(q) && q.n <= TG_QCAP;
    int found = 0;
    for (int i = 0; listed && i < q.n; i++) {
        char name[16];
        tg_old_name(q.slot[i], name, sizeof(name));
        if (q.slot[i] > TG_QCAP || nvs_get_str(h, name, NULL, &len) == ESP_ERR_NVS_NOT_FOUND) continue;
        found++;
        q.key[i][sizeof(q.key[i]) - 1] = 0;
        net_client_request_t r = {
            .dest = d,
            .method = NET_CLIENT_POST,
            .path = "/sendMessage",
            .content_type = TG_CONTENT_TYPE,
            .key = q.key[i],
            .handler = TG_H_MSG,
            .arg = (void *)(uintptr_t)(q.slot[i] + 1),
        };
        net_client_submit(&r);
    }
    nvs_close(h);
    if (found > 0) {
        ESP_LOGI(TAG, "telegram: %d message(s) from before the update still to send", found);
    } else if (listed && nvs_open(TG_OLD_NS, NVS_READWRITE, &h) == ESP_OK) {
        nvs_erase_all(h);
        nvs_commit(h);
        nvs_close(h);
    }
}

static esp_err_t tg_old_text(void *arg, char *out, size_t cap)
{
    char name[16];
    tg_old_name((int)(uintptr_t)arg - 1, name, sizeof(name));
    nvs_handle_t h;
    esp_err_t err = nvs_open(TG_OLD_NS, NVS_READONLY, &h);
    if (err != ESP_OK) return err;
    err = nvs_get_str(h, name, out, &cap);
    nvs_close(h);
    return err;
}

static void tg_old_erase(void *arg)
{
    char name[16];
    tg_old_name((int)(uintptr_t)arg - 1, name, sizeof(name));
    nvs_handle_t h;
    if (nvs_open(TG_OLD_NS, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_erase_key(h, name);
    nvs_commit(h);
    nvs_close(h);
}

/* ── Telegram's answers ───────────────────────────────────────────────── */

/* The first "update_id" in a body that did not fit. */
static bool tg_scan_update_id(const char *buf, int64_t *id)
{
    const char *p = strstr(buf, "\"update_id\":");
    if (p == NULL) return false;
    char *end = NULL;
    long long v = strtoll(p + 12, &end, 10);
    if (end == p + 12) return false;
    *id = (int64_t)v;
    return true;
}

/* How net_client reads Telegram's answers. Sends: 401 and 404 (a wrong token)
 * stop the destination; 403 and a refused chat hold the messages for the
 * owner (tg-token, tg-chat, tg-learn); any other 4xx drops the message;
 * 429 and 5xx retry, 429 after its retry_after. Polls: an unreadable answer
 * is retried; any refusal but the token's holds polling. */
static net_client_verdict_t tg_classify(const net_client_response_t *r, uint32_t *retry_after_s, void *ctx)
{
    (void)ctx;
    int s = r->status;
    bool poll = strcmp(r->handler, TG_H_POLL) == 0;
    if (s == 200) {
        int64_t id;
        if (!poll) return NET_CLIENT_DONE;
        if (r->truncated) return tg_scan_update_id(r->body, &id) ? NET_CLIENT_DONE : NET_CLIENT_RETRY;
        return strstr(r->body, "\"ok\":true") != NULL ? NET_CLIENT_DONE : NET_CLIENT_RETRY;
    }
    if (s == 429) {
        const char *p = strstr(r->body, "\"retry_after\":");
        if (p != NULL) *retry_after_s = (uint32_t)strtoul(p + 14, NULL, 10);
        return NET_CLIENT_RETRY;
    }
    if (s == 401 || s == 404) return NET_CLIENT_STOP;
    if (s >= 400 && s < 500) {
        if (poll || s == 403 || strstr(r->body, "chat not found") != NULL || strstr(r->body, "chat_id") != NULL) {
            return NET_CLIENT_HOLD;
        }
        return NET_CLIENT_DROP;
    }
    return NET_CLIENT_RETRY;
}

/* Telegram's "description" of a refusal, "" when there is none. */
static void tg_error_text(const char *buf, size_t len, char *out, size_t cap)
{
    out[0] = 0;
    jparse_ctx_t j;
    if (json_parse_start(&j, buf, (int)len) != 0) return;
    if (json_obj_get_string(&j, "description", out, (int)cap) != 0) out[0] = 0;
    json_parse_end(&j);
}

/* false when buf is not {"ok":true,"result":[...]}. */
static bool tg_parse_update(const char *buf, size_t len, tg_update_t *u)
{
    memset(u, 0, sizeof(*u));
    jparse_ctx_t j;
    if (json_parse_start(&j, buf, (int)len) != 0) return false;
    bool ok = false;
    int n = 0;
    if (json_obj_get_bool(&j, "ok", &ok) != 0 || !ok || json_obj_get_array(&j, "result", &n) != 0) {
        json_parse_end(&j);
        return false;
    }
    if (n > 0 && json_arr_get_object(&j, 0) == 0) {
        u->found = json_obj_get_int64(&j, "update_id", &u->update_id) == 0;
        if (json_obj_get_object(&j, "message") == 0) {
            if (json_obj_get_object(&j, "chat") == 0) {
                u->is_message = json_obj_get_int64(&j, "id", &u->chat) == 0;
                json_obj_leave_object(&j);
            }
            int tl = 0;
            if (json_obj_get_strlen(&j, "text", &tl) == 0 && tl >= 0) {
                u->text = (char *)malloc((size_t)tl + 1);
                if (u->text != NULL && json_obj_get_string(&j, "text", u->text, tl + 1) != 0) {
                    free(u->text);
                    u->text = NULL;
                }
            }
            json_obj_leave_object(&j);
        }
        json_arr_leave_object(&j);
    }
    json_obj_leave_array(&j);
    json_parse_end(&j);
    return true;
}

/* Telegram's {"ok":false,"description":...} into the last outcome. */
static void tg_note_error(const char *what, const net_client_result_t *r)
{
    if (r->http_status == 401 || r->http_status == 404) {
        tg_set_last("the bot token was rejected - set it again with tg-token", true);
        return;
    }
    char desc[48] = { 0 };
    if (!r->truncated) tg_error_text(r->body, r->body_len, desc, sizeof(desc));
    char last[TG_LAST_MAX];
    snprintf(last, sizeof(last), "%s: HTTP %d%s%s", what, r->http_status, desc[0] ? " " : "", desc);
    tg_set_last(last, true);
}

/* ── requests ─────────────────────────────────────────────────────────── */

static esp_err_t tg_auth(net_client_auth_t *a, void *ctx)
{
    (void)ctx;
    char token[TG_TOKEN_MAX + 4];
    tg_lock();
    snprintf(token, sizeof(token), "/bot%s", s_tg_token);
    bool have = s_tg_token[0] != 0;
    tg_unlock();
    return have ? net_client_auth_path_prefix(a, token) : ESP_ERR_INVALID_STATE;
}

static char *tg_urlencode(const char *in, size_t len, const char *prefix)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t pl = strlen(prefix);
    char *out = (char *)malloc(pl + len * 3 + 1);
    if (out == NULL) return NULL;
    memcpy(out, prefix, pl);
    size_t o = pl;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)in[i];
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
            c == '-' || c == '_' || c == '.' || c == '~') {
            out[o++] = (char)c;
        } else {
            out[o++] = '%';
            out[o++] = hex[c >> 4];
            out[o++] = hex[c & 15];
        }
    }
    out[o] = 0;
    return out;
}

/* The chat is read when the message is sent, so tg-chat and tg-learn apply
 * to messages already waiting. */
static esp_err_t tg_msg_prepare(net_client_prep_t *p, void *ctx)
{
    (void)ctx;
    int64_t chat = 0;
    if (!tg_get_chat(&chat)) return ESP_ERR_INVALID_STATE;
    char head[48] = "chat_id=";
    tg_i64_str(chat, head + 8, sizeof(head) - 8);
    snprintf(head + strlen(head), sizeof(head) - strlen(head), "&text=");
    char *old = NULL;
    if (p->arg) {
        old = (char *)malloc(TELEGRAM_NOTIFY_MAX_TEXT + 1);
        esp_err_t err = old ? tg_old_text(p->arg, old, TELEGRAM_NOTIFY_MAX_TEXT + 1) : ESP_ERR_NO_MEM;
        if (err != ESP_OK) {
            free(old);
            /* Gone or no text of ours: dropped. Anything else: tried again. */
            return err == ESP_ERR_NVS_NOT_FOUND || err == ESP_ERR_NVS_INVALID_LENGTH ? err : ESP_ERR_NO_MEM;
        }
    }
    p->body_out = old ? tg_urlencode(old, strlen(old), head) : tg_urlencode(p->body, p->body_len, head);
    free(old);
    if (p->body_out == NULL) return ESP_ERR_NO_MEM;
    p->body_out_len = strlen(p->body_out);
    return ESP_OK;
}

static void tg_msg_result(const net_client_result_t *r, void *ctx)
{
    (void)ctx;
    if (r->final && r->arg) tg_old_erase(r->arg);
    if (r->outcome == NET_CLIENT_OK) {
        tg_set_last(net_client_fixture_mode() ? "last message answered by a fixture" : "last message delivered", false);
        return;
    }
    if (r->outcome == NET_CLIENT_NETWORK) {
        char last[TG_LAST_MAX];
        snprintf(last, sizeof(last), "could not reach Telegram (%s)", esp_err_to_name(r->err));
        tg_set_last(last, true);
    } else if (r->outcome == NET_CLIENT_REJECTED) {
        tg_note_error(r->final ? "message refused and dropped" : "send failed", r);
    }
    if (!r->final && r->retry_in_s) {
        ESP_LOGW(TAG, "telegram: %u message(s) waiting, next try in %u s",
                 (unsigned)net_client_pending(s_tg_dest, TG_H_MSG), (unsigned)r->retry_in_s);
    }
}

/* The next poll, delay_ms after now. One that cannot be queued is tried again
 * later, so the device never stops listening while a callback is set. */
static void tg_submit_poll(uint32_t delay_ms)
{
    net_client_request_t q = {
        .dest = s_tg_dest,
        .method = NET_CLIENT_GET,
        .path = "/getUpdates",
        .key = "poll",
        .long_poll = true,
        .handler = TG_H_POLL,
        .resp_max = TG_RESP_MAX,
        .timeout_ms = (uint32_t)(s_cfg.poll_s + 15) * 1000,
        .delay_ms = delay_ms,
    };
    esp_err_t err = net_client_submit(&q);
    if (err != ESP_OK) {
        uint32_t later = delay_ms > TG_POLL_BACKOFF_MIN_MS ? delay_ms : TG_POLL_BACKOFF_MIN_MS;
        ESP_LOGW(TAG, "telegram: replies are not read for now (%s) - tried again in %u s", esp_err_to_name(err),
                 (unsigned)(later / 1000));
        /* From a second task between these two, the start fails: it is running. */
        esp_timer_stop(s_rearm);
        esp_timer_start_once(s_rearm, (uint64_t)later * 1000);
    }
}

static void tg_rearm_cb(void *arg)
{
    (void)arg;
    if (tg_listening() && s_tg_dest != NULL) tg_submit_poll(0);
}

/* Before the first poll of a boot the backlog is skipped: everything already
 * queued is older than this boot and is never a reply. */
static esp_err_t tg_poll_prepare(net_client_prep_t *p, void *ctx)
{
    (void)ctx;
    int64_t chat;
    if (!tg_get_chat(&chat)) return ESP_ERR_INVALID_STATE;
    s_is_skip = !s_skipped;
    if (s_is_skip) {
        p->path_out = strdup(TG_NEWEST);
    } else {
        char off[24];
        tg_i64_str(s_offset, off, sizeof(off));
        p->path_out = (char *)malloc(112);
        if (p->path_out) {
            snprintf(p->path_out, 112, "/getUpdates?offset=%s&limit=1&timeout=%d&allowed_updates=%%5B%%22message%%22%%5D",
                     off, s_cfg.poll_s);
        }
    }
    return p->path_out ? ESP_OK : ESP_ERR_NO_MEM;
}

/* Reads an answered poll: moves the offset past its update and hands a reply
 * from the owner's chat to the callback. false when it could not be read. */
static bool tg_read_poll(const net_client_result_t *r)
{
    int64_t id = 0;
    if (r->truncated) {
        if (!tg_scan_update_id(r->body, &id)) return false;
        if (s_is_skip) tg_set_offset_newest(id + 1);
        else tg_set_offset(id + 1);
        if (!s_is_skip) ESP_LOGW(TAG, "telegram: a reply too long to read was skipped");
        return true;
    }
    tg_update_t u;
    if (!tg_parse_update(r->body, r->body_len, &u)) return false;
    if (u.found && (s_is_skip || u.update_id >= s_offset)) {
        if (s_is_skip) tg_set_offset_newest(u.update_id + 1);
        else tg_set_offset(u.update_id + 1);
        int64_t chat = 0;
        tg_lock();
        telegram_notify_reply_cb_t cb = s_tg_reply_cb;
        void *cb_ctx = s_tg_reply_ctx;
        tg_unlock();
        if (!s_is_skip && u.is_message && u.text != NULL && tg_get_chat(&chat) && u.chat == chat && cb != NULL) {
            cb(u.text, cb_ctx);
        }
    }
    free(u.text);
    return true;
}

static void tg_poll_result(const net_client_result_t *r, void *ctx)
{
    (void)ctx;
    if (!r->final) {
        if (r->http_status == 409) tg_set_last("a webhook is set for this bot - delete it to read replies", true);
        else if (r->http_status != 0) tg_note_error("reading replies", r);
        return;
    }
    /* A newer poll took its place and carries the chain on. */
    if (r->outcome == NET_CLIENT_REPLACED) return;
    bool read = r->outcome == NET_CLIENT_OK && tg_read_poll(r);
    if (read && s_is_skip) s_skipped = true;
    if (!tg_listening()) return;
    if (read) {
        s_poll_backoff_ms = 0;
        tg_submit_poll(0);
        return;
    }
    uint32_t max_ms = (uint32_t)s_cfg.max_retry_s * 1000;
    s_poll_backoff_ms = s_poll_backoff_ms == 0 ? TG_POLL_BACKOFF_MIN_MS : s_poll_backoff_ms * 2;
    if (s_poll_backoff_ms > max_ms) s_poll_backoff_ms = max_ms;
    if (r->outcome == NET_CLIENT_OK) ESP_LOGW(TAG, "telegram: Telegram's answer to a poll could not be read");
    tg_submit_poll(s_poll_backoff_ms);
}

static const char *tg_outcome_name(net_client_outcome_t o)
{
    switch (o) {
    case NET_CLIENT_DROPPED: return "it could not be sent";
    case NET_CLIENT_EVICTED: return "the queue was full";
    default: return "?";
    }
}

/* Prints only: what tg-status shows is the messages' outcome, not this. */
static void tg_learn_result(const net_client_result_t *r, void *ctx)
{
    (void)ctx;
    char line[160];
    tg_update_t u;
    if (r->outcome == NET_CLIENT_NETWORK) {
        snprintf(line, sizeof(line), "tg-learn: could not reach Telegram (%s) - check the network and try again",
                 esp_err_to_name(r->err));
    } else if (r->outcome == NET_CLIENT_REPLACED) {
        snprintf(line, sizeof(line), "tg-learn: a newer tg-learn took its place");
    } else if (r->outcome == NET_CLIENT_REJECTED && (r->http_status == 401 || r->http_status == 404)) {
        snprintf(line, sizeof(line), "tg-learn: the bot token was rejected - set it again with tg-token");
    } else if (r->outcome == NET_CLIENT_REJECTED) {
        char desc[48] = { 0 };
        if (!r->truncated) tg_error_text(r->body, r->body_len, desc, sizeof(desc));
        snprintf(line, sizeof(line), "tg-learn: Telegram refused it: HTTP %d%s%s", r->http_status, desc[0] ? " " : "", desc);
    } else if (r->outcome != NET_CLIENT_OK) {
        snprintf(line, sizeof(line), "tg-learn: not asked (%s) - try again", tg_outcome_name(r->outcome));
    } else if (r->truncated) {
        snprintf(line, sizeof(line), "tg-learn: the newest message is too long to read here - send the bot a short message (hi) and run tg-learn again");
    } else if (!tg_parse_update(r->body, r->body_len, &u)) {
        snprintf(line, sizeof(line), "tg-learn: Telegram's answer could not be read - try again");
    } else {
        char chat_s[24];
        tg_i64_str(u.chat, chat_s, sizeof(chat_s));
        if (!u.found) {
            snprintf(line, sizeof(line), "tg-learn: no message found - send your bot a message from your phone, then run tg-learn again");
        } else if (!u.is_message) {
            snprintf(line, sizeof(line), "tg-learn: the newest update is not a message - send your bot a text message, then run tg-learn again");
        } else if (net_client_fixture_mode()) {
            snprintf(line, sizeof(line), "tg-learn: chat %s is in a canned answer (fixture mode) - not saved", chat_s);
        } else {
            tg_set_chat(u.chat);
            /* That message (a /start, a hello) is setup, never a reply. */
            tg_set_offset_newest(u.update_id + 1);
            s_skipped = true;
            snprintf(line, sizeof(line), "tg-learn: chat %s saved - messages now go there", chat_s);
        }
        free(u.text);
    }
    printf("%s\n", line);
}

static esp_err_t tg_learn(void)
{
    if (s_tg_dest == NULL) return ESP_ERR_INVALID_STATE;
    net_client_request_t q = {
        .dest = s_tg_dest,
        .method = NET_CLIENT_GET,
        .path = TG_NEWEST,
        .key = "learn",
        .once = true,
        .handler = TG_H_LEARN,
        .resp_max = TG_RESP_MAX,
    };
    net_client_kick(s_tg_dest);
    return net_client_submit(&q);
}

/* ── the product's API (declared in app_config.h) ─────────────────────── */

/* The length text is cut to: at most TELEGRAM_NOTIFY_MAX_TEXT bytes, whole UTF-8
 * characters. */
static size_t tg_text_len(const char *text)
{
    size_t n = strlen(text);
    if (n > TELEGRAM_NOTIFY_MAX_TEXT) {
        n = TELEGRAM_NOTIFY_MAX_TEXT;
        while (n > 0 && ((unsigned char)text[n] & 0xC0) == 0x80) n--;
    }
    return n;
}

/* A message as net_client keeps it: POST /sendMessage, the text as the body
 * (the chat is added when it is sent), durable, keyed when key is not "". */
static esp_err_t tg_enqueue(const char *key, const char *text)
{
    if (text == NULL || text[0] == 0) return ESP_ERR_INVALID_ARG;
    if (s_tg_dest == NULL) return ESP_ERR_INVALID_STATE;
    net_client_request_t q = {
        .dest = s_tg_dest,
        .method = NET_CLIENT_POST,
        .path = "/sendMessage",
        .body = text,
        .body_len = tg_text_len(text),
        .content_type = TG_CONTENT_TYPE,
        .key = key,
        .durable = true,
        .handler = TG_H_MSG,
    };
    return net_client_submit(&q);
}

esp_err_t telegram_notify_send(const char *text)
{
    return tg_enqueue("", text);
}

esp_err_t telegram_notify_send_keyed(const char *key, const char *text)
{
    if (key == NULL || key[0] == 0) return ESP_ERR_INVALID_ARG;
    return tg_enqueue(key, text);
}

esp_err_t telegram_notify_on_reply(telegram_notify_reply_cb_t cb, void *ctx)
{
    tg_lock();
    bool was = s_tg_reply_cb != NULL;
    s_tg_reply_ctx = ctx;
    s_tg_reply_cb = cb;
    tg_unlock();
    if (!was && cb != NULL && s_tg_dest != NULL) tg_submit_poll(0);
    return ESP_OK;
}

size_t telegram_notify_pending(void)
{
    return s_tg_dest ? net_client_pending(s_tg_dest, TG_H_MSG) : 0;
}

/* ── console (hands work to net_client, never sends from here) ────────── */

static int tg_token_cmd(int argc, char **argv)
{
    if (argc != 2 || strchr(argv[1], ':') == NULL || strlen(argv[1]) >= TG_TOKEN_MAX) {
        printf("usage: tg-token <token>   (the token @BotFather gave you, like 123456:ABC...)\n");
        return 1;
    }
    esp_err_t err = tg_set_token(argv[1]);
    if (err != ESP_OK) {
        printf("not saved: %s\n", esp_err_to_name(err));
        return 1;
    }
    int64_t chat;
    printf("token saved%s\n", tg_get_chat(&chat) ? "" : " - now send your bot a message and run tg-learn");
    return 0;
}

static int tg_chat_cmd(int argc, char **argv)
{
    int64_t chat = 0;
    if (argc != 2 || !tg_parse_i64(argv[1], &chat)) {
        printf("usage: tg-chat <chat id>   (a number; tg-learn finds it for you)\n");
        return 1;
    }
    tg_set_chat(chat);
    printf("chat saved\n");
    return 0;
}

static int tg_learn_cmd(int argc, char **argv)
{
    (void)argc; (void)argv;
    if (!tg_have_token()) {
        printf("tg-learn: set the bot token first: tg-token <token>\n");
        return 1;
    }
    esp_err_t err = tg_learn();
    if (err != ESP_OK) {
        printf("tg-learn: %s\n", esp_err_to_name(err));
        return 1;
    }
    printf("asking Telegram for the newest message sent to the bot - the answer is printed here in a moment\n");
    return 0;
}

static int tg_test_cmd(int argc, char **argv)
{
    char line[200] = { 0 };
    for (int i = 1; i < argc; i++) {
        if (i > 1) strlcat(line, " ", sizeof(line));
        strlcat(line, argv[i], sizeof(line));
    }
    if (line[0] == 0) snprintf(line, sizeof(line), "Test message from %s", APP_PRODUCT_NAME);
    esp_err_t err = telegram_notify_send(line);
    if (err != ESP_OK) {
        printf("not queued: %s\n", esp_err_to_name(err));
        return 1;
    }
    int64_t chat;
    if (!tg_have_token()) printf("queued - it is sent once a bot token is set (tg-token)\n");
    else if (!tg_get_chat(&chat)) printf("queued - it is sent once the chat is known (tg-learn)\n");
    else printf("queued - watch your phone\n");
    return 0;
}

static int tg_status_cmd(int argc, char **argv)
{
    (void)argc; (void)argv;
    int64_t chat = 0;
    char chat_s[24] = "not set - run tg-learn";
    if (tg_get_chat(&chat)) tg_i64_str(chat, chat_s, sizeof(chat_s));
    printf("bot token: %s\n", tg_have_token() ? "set" : "not set - run tg-token");
    printf("chat     : %s\n", chat_s);
    printf("network  : %s\n", net_client_network_up() ? "up" : "down");
    printf("waiting  : %u message(s)\n", (unsigned)telegram_notify_pending());
    printf("replies  : %s\n", tg_listening() ? "listening" : "not listening");
    char last[TG_LAST_MAX];
    tg_get_last(last, sizeof(last));
    printf("last     : %s\n", last);
    printf("(net-status shows the next try and every service)\n");
    return 0;
}

/* ── init ─────────────────────────────────────────────────────────────── */

static int clamp(int v, int lo, int hi)
{
    return v < lo ? lo : v > hi ? hi : v;
}

/* A canned answer needs no real token or chat: stand-ins, in RAM only, for
 * what is not set. */
static void tg_fixture_settings(void)
{
    tg_lock();
    if (s_tg_token[0] == 0) snprintf(s_tg_token, sizeof(s_tg_token), "0:fixture");
    if (!s_tg_have_chat) s_tg_chat = 1;
    s_tg_have_chat = true;
    tg_unlock();
}

esp_err_t telegram_notify_init(const telegram_notify_cfg_t *cfg)
{
    s_tg_lock = xSemaphoreCreateMutex();
    if (s_tg_lock == NULL) return ESP_ERR_NO_MEM;
    const esp_timer_create_args_t rearm = { .callback = tg_rearm_cb, .name = "tg_rearm" };
    esp_err_t err = esp_timer_create(&rearm, &s_rearm);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "telegram: could not start (%s) - messages will not be sent", esp_err_to_name(err));
        return err;
    }

    s_cfg = *cfg;
    s_cfg.max_pending = clamp(cfg->max_pending, 1, TG_QCAP);
    s_cfg.max_retry_s = clamp(cfg->max_retry_s, 5, 3600);
    s_cfg.poll_s = clamp(cfg->poll_s, 1, 50);
    tg_load_settings();

    static const net_client_fixture_t fixtures[] = {
        { NET_CLIENT_POST, "/sendMessage", 200, 0, "{\"ok\":true}" },
        { NET_CLIENT_GET, TG_NEWEST, 200, 0,
          "{\"ok\":true,\"result\":[{\"update_id\":1,\"message\":{\"chat\":{\"id\":1},\"text\":\"hi\"}}]}" },
    };
    static net_client_dest_cfg_t dest = {
        .id = TG_DEST,
        .base_url = "https://api.telegram.org",
        /* Telegram asks bots for at most about one message a second to a chat. */
        .min_interval_ms = 1000,
        .timeout_ms = 20000,
        .auth = tg_auth,
        .classify = tg_classify,
        .fixtures = fixtures,
        .n_fixtures = sizeof(fixtures) / sizeof(fixtures[0]),
    };
    dest.max_waiting = (uint16_t)(s_cfg.max_pending + 2);
    dest.backoff_max_s = (uint16_t)s_cfg.max_retry_s;
    dest.stop_retry_s = (uint32_t)s_cfg.max_retry_s;
    const net_client_handler_cfg_t handlers[] = {
        { .id = TG_H_MSG, .on_result = tg_msg_result, .prepare = tg_msg_prepare,
          .max_waiting = (uint16_t)s_cfg.max_pending, .evict_when_full = true },
        { .id = TG_H_POLL, .on_result = tg_poll_result, .prepare = tg_poll_prepare },
        { .id = TG_H_LEARN, .on_result = tg_learn_result },
    };
    net_client_dest_t d = NULL;
    err = net_client_register(&dest, &d);
    for (size_t i = 0; err == ESP_OK && i < sizeof(handlers) / sizeof(handlers[0]); i++) {
        err = net_client_handler_register(&handlers[i]);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "telegram: could not register with net_client (%s) - messages will not be sent", esp_err_to_name(err));
        return err;
    }
    s_tg_dest = d;
    if (net_client_fixture_mode()) tg_fixture_settings();
    else tg_old_submit(s_tg_dest);
    if (tg_listening()) tg_submit_poll(0);
    int64_t chat;
    if (!tg_have_token()) ESP_LOGW(TAG, "telegram: no bot token - run: tg-token <token>");
    else if (!tg_get_chat(&chat)) ESP_LOGW(TAG, "telegram: no chat - send the bot a message, then run: tg-learn");

    const struct { const char *command; const char *help; esp_console_cmd_func_t func; } cmds[] = {
        { "tg-token", "Set the Telegram bot token: tg-token <token from @BotFather>", &tg_token_cmd },
        { "tg-chat",  "Set the Telegram chat id by hand: tg-chat <id>",               &tg_chat_cmd  },
        { "tg-learn", "Learn the chat id from the newest message sent to the bot",    &tg_learn_cmd },
        { "tg-test",  "Queue a test message: tg-test [text]",                         &tg_test_cmd  },
        { "tg-status", "Telegram settings, network and waiting messages",             &tg_status_cmd },
    };
    for (size_t i = 0; i < sizeof(cmds) / sizeof(cmds[0]); i++) {
        esp_console_cmd_t c;
        memset(&c, 0, sizeof(c));
        c.command = cmds[i].command;
        c.help = cmds[i].help;
        c.func = cmds[i].func;
        esp_console_cmd_register(&c);
    }
    return ESP_OK;
}
