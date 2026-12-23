/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* Every handler callback runs on the net_client task, and a request is freed
 * only there (or at start, before the task exists), so a request the task
 * holds stays valid while another task submits. Only that task writes flash. */
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <esp_console.h>
#include <esp_crt_bundle.h>
#include <esp_event.h>
#include <esp_http_client.h>
#include <esp_log.h>
#include <esp_netif.h>
#include <esp_random.h>
#include <esp_system.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>
#include <nvs.h>
#include "net_client.h"

static const char *TAG = "net_client";

#define NC_MAX_DESTS     4
#define NC_MAX_HANDLERS  8
#define NC_DEFAULT_MAX_WAITING 16
#define NC_NET_DOWN_RECHECK_US 5000000LL
#define NC_FOREVER INT64_MAX
/* The wait instead of a hold decided on a setting that changed meanwhile. */
#define NC_KICKED_RETRY_US     1000000LL
/* The first wait after a failure, doubling up to backoff_max_s. */
#define NC_BACKOFF_MIN_S       5
/* Answers retried before a request (not a long poll) is dropped. */
#define NC_MAX_ANSWERED_FAILS  8

#define NC_SLOTS        32
#define NC_RECORD_HEAD  64
#define NC_RECORD_MAX   (NC_RECORD_HEAD + NET_CLIENT_DURABLE_MAX)
/* Flash the records may take together at most. */
#define NC_STORE_BYTES_MAX 16384
#define NC_NS "zc_net"
#define NC_KEY_FIXTURE "fixture"
/* Entries (32 bytes each) of the partition the records never take, for
 * every other user of it: a quarter, at least 64. */
#define NC_FLOOR_MIN_ENTRIES 64

/* TLS with the certificate bundle, and the JSON a handler parses, run on
 * this task. */
#define NC_TASK_STACK 10240
#define NC_TASK_PRIO  4
#define NC_IO_BUF     1024
/* esp_http_client writes "METHOD target HTTP/1.1\r\n" and the first header
 * (User-Agent, set at init) into one buffer, refusing a request line that
 * does not fit; each later header line ("name: value\r\n") must fit alone. */
_Static_assert(7 + 1 + NET_CLIENT_TARGET_MAX + 11 + 12 + 128 + 2 + 3 <= NC_IO_BUF,
               "a request line and the User-Agent must fit the HTTP client's buffer");
_Static_assert(NET_CLIENT_HEADER_MAX + 4 + 3 <= NC_IO_BUF, "a header line must fit the HTTP client's buffer");

typedef struct nc_req nc_req_t;
struct nc_req {
    nc_req_t *next;
    struct net_client_dest *dest;   /* NULL while an orphan loaded from flash */
    int handler;                    /* -1 until its handler registers */
    char dest_id[NET_CLIENT_ID_MAX + 1];
    char handler_id[NET_CLIENT_ID_MAX + 1];
    char key[NET_CLIENT_KEY_MAX + 1];
    net_client_method_t method;
    char *path;
    char *ctype;
    char *body;                     /* NULL with slot >= 0: the body is on flash */
    size_t body_len;
    void *arg;
    uint32_t seq;
    int slot;
    uint16_t rec_len;
    uint16_t resp_max;
    uint32_t timeout_ms;
    int64_t not_before;             /* a long poll keeps its own backoff */
    uint32_t backoff_ms;
    uint8_t answered_fails;
    bool want_persist;              /* durable, not on flash yet */
    bool in_flight, long_poll, once;
    net_client_outcome_t outcome;   /* while in the done list */
};

struct net_client_dest {
    net_client_dest_cfg_t cfg;
    char id[NET_CLIENT_ID_MAX + 1];
    nc_req_t *head;
    /* When its next request may start. */
    int64_t held_until;   /* no credential (forever), or STOP */
    int64_t not_before;   /* our backoff */
    int64_t server_until; /* the wait the service asked for */
    int64_t last_start;
    int64_t hold[NC_MAX_HANDLERS]; /* per handler: prepare said wait (forever), or HOLD */
    uint32_t backoff_ms;
    uint32_t kicks;       /* counts them, so a hold decided before one is not kept after it */
    bool in_flight;
    bool has_last;
    int last_status;
    esp_err_t last_err;
    size_t origin_len;    /* "https://" and the host */
};

typedef struct {
    char id[NET_CLIENT_ID_MAX + 1];
    net_client_handler_cfg_t cfg;
} nc_handler_t;

typedef struct {
    net_client_method_t method;
    const char *url;          /* carries the credential: never logged */
    const net_client_header_t *headers;
    size_t n_headers;
    const char *body;
    size_t body_len;
    uint32_t timeout_ms;
    size_t resp_max;
    char *resp;               /* resp_max + 1 bytes */
} nc_http_req_t;

typedef struct {
    esp_err_t err;            /* ESP_OK: an answer came back */
    int status;
    size_t len;
    bool truncated;
    uint32_t retry_after_s;   /* its Retry-After header, 0 none */
} nc_http_resp_t;

struct net_client_auth {
    char *prefix;
    char *query;
    net_client_header_t hdr[4];
    int n_hdr;
};

static struct net_client_dest s_dests[NC_MAX_DESTS];
static int s_n_dests;
static nc_handler_t s_handlers[NC_MAX_HANDLERS];
static int s_n_handlers;
static nc_req_t *s_orphans;
static nc_req_t *s_done;
static bool s_inited, s_started;
static bool s_fixture; /* for the whole boot: no network, and nothing read from or written to the store */
static int s_rr;
static uint32_t s_seq; /* the order requests are sent in, kept in their records */
static uint32_t s_slots_used;
static size_t s_bytes_used;
static SemaphoreHandle_t s_lock;
static TaskHandle_t s_task;
static volatile bool s_net;

static void register_commands(void);
static esp_err_t start_task(void);

static void nc_lock(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
}

static void nc_unlock(void)
{
    xSemaphoreGive(s_lock);
}

static void nc_wake(void)
{
    if (s_task != NULL) xTaskNotifyGive(s_task);
}

/* ── small helpers ─────────────────────────────────────────────────────── */

static char *dup_n(const char *s, size_t n)
{
    char *d = (char *)malloc(n + 1);
    if (d == NULL) return NULL;
    if (n) memcpy(d, s, n);
    d[n] = 0;
    return d;
}

static char *dup_s(const char *s)
{
    return s ? dup_n(s, strlen(s)) : NULL;
}

/* A key that fits is kept as it is; a longer one becomes its first bytes, '~'
 * and a 32-bit hash of the whole key, the same every time. */
static void key_fit(const char *key, char out[NET_CLIENT_KEY_MAX + 1])
{
    memset(out, 0, NET_CLIENT_KEY_MAX + 1);
    if (key == NULL) return;
    size_t n = strlen(key);
    if (n <= NET_CLIENT_KEY_MAX) {
        memcpy(out, key, n);
        return;
    }
    uint32_t h = 2166136261u; /* FNV-1a */
    for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char)key[i]) * 16777619u;
    static const char hex[] = "0123456789abcdef";
    size_t head = NET_CLIENT_KEY_MAX - 9;
    memcpy(out, key, head);
    out[head] = '~';
    for (int i = 0; i < 8; i++) out[head + 1 + i] = hex[(h >> (28 - 4 * i)) & 0xF];
}

static bool id_ok(const char *id)
{
    return id != NULL && id[0] != 0 && strlen(id) <= NET_CLIENT_ID_MAX;
}

/* Printable ASCII, no space and no '#': what ESP-IDF's URL parser takes. */
static bool url_ok(const char *s)
{
    for (; *s; s++) {
        if (*s <= ' ' || *s > '~' || *s == '#') return false;
    }
    return true;
}

/* No line break or other control character, none the HTTP client writes
 * itself, and short enough for its buffer, which it does not check. */
static bool header_ok(const char *name, const char *value)
{
    static const char *const reserved[] = { "Host", "Content-Length", "Transfer-Encoding", "Connection" };
    for (size_t i = 0; i < sizeof(reserved) / sizeof(reserved[0]); i++) {
        if (strcasecmp(name, reserved[i]) == 0) return false;
    }
    for (const char *c = name; *c; c++) {
        if (iscntrl((unsigned char)*c)) return false;
    }
    for (const char *c = value; *c; c++) {
        if (iscntrl((unsigned char)*c)) return false;
    }
    return strlen(name) + strlen(value) <= NET_CLIENT_HEADER_MAX;
}

static int handler_find(const char *id)
{
    for (int i = 0; i < s_n_handlers; i++) {
        if (strcmp(s_handlers[i].id, id) == 0) return i;
    }
    return -1;
}

static bool dest_valid(net_client_dest_t d)
{
    return d != NULL && d >= s_dests && d < s_dests + s_n_dests;
}

static void req_free(nc_req_t *r)
{
    if (r == NULL) return;
    free(r->path);
    free(r->ctype);
    free(r->body);
    free(r);
}

static int64_t max64(int64_t a, int64_t b)
{
    return a > b ? a : b;
}

/* ── lists (callers hold the lock) ─────────────────────────────────────── */

static void list_append(nc_req_t **head, nc_req_t *r)
{
    r->next = NULL;
    while (*head) head = &(*head)->next;
    *head = r;
}

static void list_insert_by_seq(nc_req_t **head, nc_req_t *r)
{
    while (*head && (*head)->seq <= r->seq) head = &(*head)->next;
    r->next = *head;
    *head = r;
}

static void list_remove(nc_req_t **head, nc_req_t *r)
{
    for (; *head; head = &(*head)->next) {
        if (*head == r) {
            *head = r->next;
            r->next = NULL;
            return;
        }
    }
}

static void unlink_to_done(nc_req_t *r, net_client_outcome_t outcome)
{
    list_remove(&r->dest->head, r);
    r->outcome = outcome;
    list_append(&s_done, r);
}

static bool waiting(const nc_req_t *r)
{
    return !r->in_flight;
}

/* ── durable records ───────────────────────────────────────────────────── */

/* One NVS blob per request (r0..r31) in the default partition, so
 * app_utils_factory_reset() erases them with everything else. Order is the
 * sequence number inside each record: no index to rewrite. */
static void slot_key(int slot, char *key, size_t cap)
{
    snprintf(key, cap, "r%d", slot);
}

static esp_err_t nc_store_write(int slot, const uint8_t *rec, size_t len)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NC_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    char key[12];
    slot_key(slot, key, sizeof(key));
    err = nvs_set_blob(h, key, rec, len);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}

/* Whether a record of len bytes still leaves the partition the share kept
 * for everyone else. */
static bool nc_store_room(size_t len)
{
    nvs_stats_t st;
    if (nvs_get_stats(NULL, &st) != ESP_OK) return true;
    size_t floor = st.total_entries / 4;
    if (floor < NC_FLOOR_MIN_ENTRIES) floor = NC_FLOOR_MIN_ENTRIES;
    /* A blob: its header, an index entry, and its data in 32-byte entries. */
    size_t need = (len + 31) / 32 + 2;
    return st.available_entries >= need + floor;
}

/* *len: in, the buffer's size; out, the record's. */
static esp_err_t nc_store_read(int slot, uint8_t *buf, size_t *len)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NC_NS, NVS_READONLY, &h);
    if (err != ESP_OK) return err;
    char key[12];
    slot_key(slot, key, sizeof(key));
    err = nvs_get_blob(h, key, buf, len);
    nvs_close(h);
    return err;
}

static void nc_store_erase(int slot)
{
    nvs_handle_t h;
    if (nvs_open(NC_NS, NVS_READWRITE, &h) != ESP_OK) return;
    char key[12];
    slot_key(slot, key, sizeof(key));
    nvs_erase_key(h, key);
    nvs_commit(h);
    nvs_close(h);
}

/* Not ESP_OK: which slots are in use is not known. */
static esp_err_t nc_store_each(void (*fn)(int slot, esp_err_t err, const uint8_t *rec, size_t len))
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NC_NS, NVS_READONLY, &h);
    if (err != ESP_OK) return err == ESP_ERR_NVS_NOT_FOUND ? ESP_OK : err;
    uint8_t *buf = (uint8_t *)malloc(NC_RECORD_MAX);
    if (buf == NULL) {
        nvs_close(h);
        return ESP_ERR_NO_MEM;
    }
    for (int s = 0; s < NC_SLOTS; s++) {
        char key[12];
        slot_key(s, key, sizeof(key));
        size_t len = NC_RECORD_MAX;
        err = nvs_get_blob(h, key, buf, &len);
        if (err != ESP_ERR_NVS_NOT_FOUND) fn(s, err, buf, err == ESP_OK ? len : 0);
    }
    free(buf);
    nvs_close(h);
    return ESP_OK;
}

/* The next boot is in fixture mode; take: whether this one is, once. Beside
 * the records, so a boot that cannot clear it is an ordinary one. */
static esp_err_t nc_store_fixture_ask(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NC_NS, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_i64(h, NC_KEY_FIXTURE, 1);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}

static bool nc_store_fixture_take(void)
{
    nvs_handle_t h;
    int64_t on;
    if (nvs_open(NC_NS, NVS_READONLY, &h) != ESP_OK) return false;
    esp_err_t err = nvs_get_i64(h, NC_KEY_FIXTURE, &on);
    nvs_close(h);
    if (err != ESP_OK || nvs_open(NC_NS, NVS_READWRITE, &h) != ESP_OK) return false;
    bool taken = nvs_erase_key(h, NC_KEY_FIXTURE) == ESP_OK && nvs_commit(h) == ESP_OK;
    nvs_close(h);
    return taken;
}

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { put16(p, (uint16_t)v); put16(p + 2, (uint16_t)(v >> 16)); }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }
static uint32_t get32(const uint8_t *p) { return (uint32_t)get16(p) | ((uint32_t)get16(p + 2) << 16); }

/* Version 1: [0] 1, [1] method, [2] path length, [4] sequence, [8] content
 * type length, [10] body length, [12] resp_max, then the destination, handler
 * and key ids at 16, 32 and 48 (16 bytes each), then path, type and body. */
static size_t rec_size(const nc_req_t *r)
{
    return NC_RECORD_HEAD + strlen(r->path) + (r->ctype ? strlen(r->ctype) : 0) + r->body_len;
}

static size_t rec_encode(const nc_req_t *r, uint8_t *buf)
{
    size_t pl = strlen(r->path), cl = r->ctype ? strlen(r->ctype) : 0;
    memset(buf, 0, NC_RECORD_HEAD);
    buf[0] = 1;
    buf[1] = (uint8_t)r->method;
    put16(buf + 2, (uint16_t)pl);
    put32(buf + 4, r->seq);
    put16(buf + 8, (uint16_t)cl);
    put16(buf + 10, (uint16_t)r->body_len);
    put16(buf + 12, r->resp_max);
    memcpy(buf + 16, r->dest->id, strlen(r->dest->id));
    memcpy(buf + 32, r->handler_id, strlen(r->handler_id));
    memcpy(buf + 48, r->key, strlen(r->key));
    uint8_t *p = buf + NC_RECORD_HEAD;
    memcpy(p, r->path, pl);
    if (cl) memcpy(p + pl, r->ctype, cl);
    if (r->body_len) memcpy(p + pl + cl, r->body, r->body_len);
    return NC_RECORD_HEAD + pl + cl + r->body_len;
}

typedef struct {
    uint8_t method;
    uint32_t seq;
    uint16_t resp_max;
    char dest[NET_CLIENT_ID_MAX + 1], handler[NET_CLIENT_ID_MAX + 1], key[NET_CLIENT_KEY_MAX + 1];
    const char *path, *ctype, *body;
    size_t path_len, ctype_len, body_len;
} nc_rec_t;

static bool rec_decode(const uint8_t *buf, size_t len, nc_rec_t *o)
{
    if (buf == NULL || len < NC_RECORD_HEAD || buf[0] != 1 || buf[1] > NET_CLIENT_DELETE) return false;
    memset(o, 0, sizeof(*o));
    o->method = buf[1];
    o->path_len = get16(buf + 2);
    o->seq = get32(buf + 4);
    o->ctype_len = get16(buf + 8);
    o->body_len = get16(buf + 10);
    o->resp_max = get16(buf + 12);
    if (NC_RECORD_HEAD + o->path_len + o->ctype_len + o->body_len != len || o->path_len == 0) return false;
    memcpy(o->dest, buf + 16, NET_CLIENT_ID_MAX);
    memcpy(o->handler, buf + 32, NET_CLIENT_ID_MAX);
    memcpy(o->key, buf + 48, NET_CLIENT_KEY_MAX);
    o->path = (const char *)buf + NC_RECORD_HEAD;
    o->ctype = o->path + o->path_len;
    o->body = o->ctype + o->ctype_len;
    return o->dest[0] != 0 && o->handler[0] != 0;
}

static int slot_alloc(void)
{
    for (int s = 0; s < NC_SLOTS; s++) {
        if (!(s_slots_used & (1u << s))) return s;
    }
    return -1;
}

static void slot_release(int slot, uint16_t len)
{
    if (slot < 0) return;
    s_slots_used &= ~(1u << slot);
    s_bytes_used -= len;
}

/* Writes one durable request that is not on flash yet and drops its RAM copy
 * of the body; false when there is none. Each is tried once: what cannot be
 * written stays in RAM and is sent all the same. */
static bool persist_one(void)
{
    nc_req_t *r = NULL;
    nc_lock();
    for (int i = 0; i < s_n_dests && r == NULL; i++) {
        for (r = s_dests[i].head; r && !r->want_persist; r = r->next) {
        }
    }
    if (r == NULL) {
        nc_unlock();
        return false;
    }
    r->want_persist = false;
    nc_unlock();

    size_t need = rec_size(r);
    int slot = slot_alloc();
    esp_err_t err = ESP_ERR_NVS_NOT_ENOUGH_SPACE;
    if (slot >= 0 && s_bytes_used + need <= NC_STORE_BYTES_MAX && nc_store_room(need)) {
        uint8_t *buf = (uint8_t *)malloc(need);
        err = buf ? nc_store_write(slot, buf, rec_encode(r, buf)) : ESP_ERR_NO_MEM;
        free(buf);
    }
    if (err == ESP_OK) {
        r->slot = slot;
        r->rec_len = (uint16_t)need;
        free(r->body);
        r->body = NULL;
        s_slots_used |= 1u << slot;
        s_bytes_used += need;
        return true;
    }
    ESP_LOGW(TAG, "%s: no room on flash for a request (%s) - it is sent, but a restart before that loses it", r->dest->id,
             esp_err_to_name(err));
    return true;
}

static void forget_slot(nc_req_t *r)
{
    if (r->slot < 0) return;
    nc_store_erase(r->slot);
    nc_lock();
    slot_release(r->slot, r->rec_len);
    nc_unlock();
    r->slot = -1;
}

/* Reading it again would not help. */
static bool record_damaged(esp_err_t err)
{
    return err == ESP_ERR_NVS_NOT_FOUND || err == ESP_ERR_NVS_INVALID_LENGTH || err == ESP_ERR_INVALID_RESPONSE;
}

static bool same_queue_key(const nc_req_t *a, const nc_req_t *b)
{
    return a->key[0] && strcmp(a->dest_id, b->dest_id) == 0 && strcmp(a->handler_id, b->handler_id) == 0 &&
           strcmp(a->key, b->key) == 0;
}

static void load_one(int slot, esp_err_t err, const uint8_t *rec, size_t len)
{
    nc_rec_t o;
    if (record_damaged(err) || (err == ESP_OK && !rec_decode(rec, len, &o))) {
        ESP_LOGW(TAG, "a stored request could not be read - erased");
        nc_store_erase(slot);
        return;
    }
    /* Counted first: a record that cannot be loaded now stays for the next
     * boot, and nothing is written over it. */
    s_slots_used |= 1u << slot;
    s_bytes_used += len;
    if (err != ESP_OK) return;
    nc_req_t *r = (nc_req_t *)calloc(1, sizeof(*r));
    if (r == NULL) return;
    r->path = dup_n(o.path, o.path_len);
    r->ctype = o.ctype_len ? dup_n(o.ctype, o.ctype_len) : NULL;
    if (r->path == NULL || (o.ctype_len && r->ctype == NULL)) {
        req_free(r);
        return;
    }
    strlcpy(r->dest_id, o.dest, sizeof(r->dest_id));
    strlcpy(r->handler_id, o.handler, sizeof(r->handler_id));
    strlcpy(r->key, o.key, sizeof(r->key));
    r->method = (net_client_method_t)o.method;
    r->body_len = o.body_len;
    r->seq = o.seq;
    r->slot = slot;
    r->rec_len = (uint16_t)len;
    r->resp_max = o.resp_max;
    r->handler = -1;
    if (o.seq >= s_seq) s_seq = o.seq + 1;
    /* A key stored twice (a restart between writing the newer copy and
     * erasing the older) keeps the newer. */
    for (nc_req_t *x = s_orphans; x; x = x->next) {
        if (!same_queue_key(x, r)) continue;
        nc_req_t *older = x->seq < r->seq ? x : r;
        if (older == x) list_remove(&s_orphans, x);
        nc_store_erase(older->slot);
        slot_release(older->slot, older->rec_len);
        req_free(older);
        if (older == r) return;
        break;
    }
    list_insert_by_seq(&s_orphans, r);
}

/* ── init, registration ────────────────────────────────────────────────── */

static void on_ip(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg; (void)base; (void)data;
    s_net = (id == IP_EVENT_STA_GOT_IP);
    if (s_net) nc_wake();
}

esp_err_t net_client_init(void)
{
    if (s_inited) return ESP_OK;
    s_lock = xSemaphoreCreateMutex();
    if (s_lock == NULL) return ESP_ERR_NO_MEM;
    esp_err_t err = esp_netif_init();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) ESP_LOGE(TAG, "esp_netif_init: %s", esp_err_to_name(err));
    err = esp_event_loop_create_default();
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) ESP_LOGE(TAG, "event loop: %s", esp_err_to_name(err));
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_ip, NULL);
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_LOST_IP, on_ip, NULL);
    register_commands();
    s_inited = true;
    s_fixture = nc_store_fixture_take();
    if (s_fixture) ESP_LOGW(TAG, "fixture mode: answers are canned until the next restart");
    else if (nc_store_each(load_one) != ESP_OK) s_slots_used = UINT32_MAX;
    int n = 0;
    for (nc_req_t *r = s_orphans; r; r = r->next) n++;
    if (n > 0) ESP_LOGI(TAG, "%d request(s) from before the restart still to send", n);
    return ESP_OK;
}

static void resolve_handlers(nc_req_t *list)
{
    for (nc_req_t *r = list; r; r = r->next) {
        if (r->handler < 0) r->handler = handler_find(r->handler_id);
    }
}

esp_err_t net_client_register(const net_client_dest_cfg_t *cfg, net_client_dest_t *out)
{
    if (cfg == NULL || out == NULL || !id_ok(cfg->id) || cfg->base_url == NULL ||
        strncmp(cfg->base_url, "https://", 8) != 0 || !url_ok(cfg->base_url)) {
        return ESP_ERR_INVALID_ARG;
    }
    for (size_t i = 0; i < cfg->n_headers; i++) {
        if (!header_ok(cfg->headers[i].name, cfg->headers[i].value)) return ESP_ERR_INVALID_ARG;
    }
    esp_err_t err = net_client_init();
    if (err != ESP_OK) return err;
    nc_lock();
    for (int i = 0; i < s_n_dests; i++) {
        if (strcmp(s_dests[i].id, cfg->id) == 0) {
            nc_unlock();
            return ESP_ERR_INVALID_STATE;
        }
    }
    if (s_n_dests >= NC_MAX_DESTS) {
        nc_unlock();
        return ESP_ERR_NO_MEM;
    }
    struct net_client_dest *d = &s_dests[s_n_dests++];
    memset(d, 0, sizeof(*d));
    d->cfg = *cfg;
    if (!d->cfg.max_waiting) d->cfg.max_waiting = NC_DEFAULT_MAX_WAITING;
    if (!d->cfg.backoff_max_s) d->cfg.backoff_max_s = 60;
    if (!d->cfg.stop_retry_s) d->cfg.stop_retry_s = 900;
    if (!d->cfg.timeout_ms) d->cfg.timeout_ms = 20000;
    strlcpy(d->id, cfg->id, sizeof(d->id));
    d->cfg.id = d->id;
    d->origin_len = 8 + strcspn(d->cfg.base_url + 8, "/");
    d->last_start = -(int64_t)d->cfg.min_interval_ms * 1000;
    for (nc_req_t *r = s_orphans, *next; r; r = next) {
        next = r->next;
        if (strcmp(r->dest_id, d->id) != 0) continue;
        list_remove(&s_orphans, r);
        r->dest = d;
        list_append(&d->head, r);
    }
    resolve_handlers(d->head);
    *out = d;
    nc_unlock();
    return ESP_OK;
}

esp_err_t net_client_handler_register(const net_client_handler_cfg_t *cfg)
{
    if (cfg == NULL || !id_ok(cfg->id) || cfg->on_result == NULL) return ESP_ERR_INVALID_ARG;
    esp_err_t err = net_client_init();
    if (err != ESP_OK) return err;
    nc_lock();
    if (handler_find(cfg->id) >= 0) {
        nc_unlock();
        return ESP_ERR_INVALID_STATE;
    }
    if (s_n_handlers >= NC_MAX_HANDLERS) {
        nc_unlock();
        return ESP_ERR_NO_MEM;
    }
    nc_handler_t *h = &s_handlers[s_n_handlers++];
    strlcpy(h->id, cfg->id, sizeof(h->id));
    h->cfg = *cfg;
    h->cfg.id = h->id;
    for (int i = 0; i < s_n_dests; i++) resolve_handlers(s_dests[i].head);
    nc_unlock();
    return ESP_OK;
}

/* ── submit ────────────────────────────────────────────────────────────── */

static int count_waiting(const struct net_client_dest *d)
{
    int n = 0;
    for (const nc_req_t *r = d->head; r; r = r->next) {
        if (waiting(r) && !r->long_poll) n++;
    }
    return n;
}

/* A handler's requests, the one in flight included. */
static int count_handler(const struct net_client_dest *d, int handler)
{
    int n = 0;
    for (const nc_req_t *r = d->head; r; r = r->next) {
        if (!r->long_poll && r->handler == handler) n++;
    }
    return n;
}

/* The handler's oldest waiting keyed request, else its oldest. */
static nc_req_t *evict_victim(struct net_client_dest *d, int handler)
{
    nc_req_t *oldest = NULL;
    for (nc_req_t *r = d->head; r; r = r->next) {
        if (!waiting(r) || r->long_poll || r->handler != handler) continue;
        if (r->key[0]) return r;
        if (oldest == NULL) oldest = r;
    }
    return oldest;
}

/* More requests than a handler's cap came back from flash (the cap shrank):
 * the keyed go first. Caller holds the lock. */
static void trim_to_caps(struct net_client_dest *d)
{
    for (int h = 0; h < s_n_handlers; h++) {
        const net_client_handler_cfg_t *c = &s_handlers[h].cfg;
        if (!c->max_waiting || !c->evict_when_full) continue;
        nc_req_t *v;
        while (count_handler(d, h) > c->max_waiting && (v = evict_victim(d, h)) != NULL) {
            unlink_to_done(v, NET_CLIENT_EVICTED);
        }
    }
}

esp_err_t net_client_submit(const net_client_request_t *q)
{
    if (q == NULL || q->path == NULL || (q->path[0] != '/' && q->path[0] != '?') || q->handler == NULL ||
        (unsigned)q->method > NET_CLIENT_DELETE || q->resp_max > NET_CLIENT_RESP_MAX ||
        (q->body_len && q->body == NULL)) {
        return ESP_ERR_INVALID_ARG;
    }
    if (q->durable && (q->arg || q->long_poll)) return ESP_ERR_INVALID_ARG;
    if (q->delay_ms && !q->long_poll) return ESP_ERR_INVALID_ARG;
    size_t ctl = q->content_type ? strlen(q->content_type) : 0;
    if (q->durable && strlen(q->path) + ctl + q->body_len > NET_CLIENT_DURABLE_MAX) return ESP_ERR_INVALID_SIZE;
    if (ctl && !header_ok("Content-Type", q->content_type)) return ESP_ERR_INVALID_ARG;
    if (!s_inited) return ESP_ERR_INVALID_STATE;

    nc_req_t *r = (nc_req_t *)calloc(1, sizeof(*r));
    if (r == NULL) return ESP_ERR_NO_MEM;
    r->path = dup_s(q->path);
    r->ctype = ctl ? dup_s(q->content_type) : NULL;
    r->body = q->body_len ? dup_n((const char *)q->body, q->body_len) : NULL;
    if (r->path == NULL || (ctl && r->ctype == NULL) || (q->body_len && r->body == NULL)) {
        req_free(r);
        return ESP_ERR_NO_MEM;
    }
    r->body_len = q->body_len;
    r->method = q->method;
    key_fit(q->key, r->key);
    strlcpy(r->handler_id, q->handler, sizeof(r->handler_id));
    r->arg = q->arg;
    r->slot = -1;
    r->resp_max = q->resp_max ? q->resp_max : NET_CLIENT_RESP_DEFAULT;
    r->timeout_ms = q->timeout_ms;
    r->want_persist = q->durable && !s_fixture;
    r->long_poll = q->long_poll;
    r->once = q->once;

    nc_lock();
    struct net_client_dest *d = q->dest;
    if (!dest_valid(d)) {
        nc_unlock();
        req_free(r);
        return ESP_ERR_INVALID_ARG;
    }
    r->handler = handler_find(q->handler);
    if (r->handler < 0) {
        nc_unlock();
        req_free(r);
        return ESP_ERR_NOT_FOUND;
    }
    strlcpy(r->dest_id, d->id, sizeof(r->dest_id));
    nc_req_t *victim = NULL;
    net_client_outcome_t why = NET_CLIENT_REPLACED;
    if (r->key[0]) {
        for (nc_req_t *o = d->head; o; o = o->next) {
            if (waiting(o) && o->handler == r->handler && strcmp(o->key, r->key) == 0) {
                victim = o;
                break;
            }
        }
    }
    if (victim == NULL && !r->long_poll) {
        const net_client_handler_cfg_t *hc = &s_handlers[r->handler].cfg;
        bool full = count_waiting(d) >= d->cfg.max_waiting;
        if (!full && hc->max_waiting && count_handler(d, r->handler) >= hc->max_waiting) {
            if (hc->evict_when_full) victim = evict_victim(d, r->handler);
            why = NET_CLIENT_EVICTED;
            full = victim == NULL;
        }
        if (full) {
            nc_unlock();
            req_free(r);
            return ESP_ERR_NO_MEM;
        }
    }
    char victim_key[NET_CLIENT_KEY_MAX + 1] = { 0 };
    if (victim) {
        strlcpy(victim_key, victim->key, sizeof(victim_key));
        unlink_to_done(victim, why);
    }
    r->dest = d;
    r->seq = s_seq++;
    r->not_before = esp_timer_get_time() + (int64_t)q->delay_ms * 1000;
    list_append(&d->head, r);
    unsigned cap = s_handlers[r->handler].cfg.max_waiting;
    nc_unlock();

    if (victim && why == NET_CLIENT_REPLACED) {
        ESP_LOGI(TAG, "%s: the waiting \"%s\" request was replaced by a newer one", d->id, victim_key);
    } else if (victim) {
        ESP_LOGW(TAG, "%s: %u requests waiting - the oldest%s%s%s was dropped", d->id, cap,
                 victim_key[0] ? " \"" : "", victim_key, victim_key[0] ? "\"" : "");
    }
    nc_wake();
    return ESP_OK;
}

/* Caller holds the lock. */
static void kick_locked(struct net_client_dest *d)
{
    d->kicks++;
    d->held_until = 0;
    d->not_before = 0;
    d->backoff_ms = 0;
    memset(d->hold, 0, sizeof(d->hold));
    for (nc_req_t *r = d->head; r; r = r->next) {
        r->backoff_ms = 0;
        r->not_before = 0;
    }
}

void net_client_kick(net_client_dest_t d)
{
    if (!s_inited) return;
    nc_lock();
    if (dest_valid(d)) kick_locked(d);
    nc_unlock();
    nc_wake();
}

size_t net_client_pending(net_client_dest_t d, const char *handler)
{
    size_t n = 0;
    if (!s_inited) return 0;
    nc_lock();
    if (dest_valid(d)) {
        int h = handler ? handler_find(handler) : -1;
        for (nc_req_t *r = d->head; r; r = r->next) {
            if (!handler || (h >= 0 && r->handler == h)) n++;
        }
    }
    nc_unlock();
    return n;
}

bool net_client_network_up(void)
{
    if (s_net) return true;
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    esp_netif_ip_info_t ip = { 0 };
    return sta != NULL && esp_netif_get_ip_info(sta, &ip) == ESP_OK && ip.ip.addr != 0;
}

bool net_client_fixture_mode(void)
{
    return s_fixture;
}

esp_err_t net_client_start(void)
{
    esp_err_t err = net_client_init();
    if (err != ESP_OK || s_started) return err;
    nc_req_t *gone = NULL;
    nc_lock();
    for (nc_req_t *r = s_orphans, *next; r; r = next) {
        next = r->next;
        list_remove(&s_orphans, r);
        list_append(&gone, r);
    }
    for (int i = 0; i < s_n_dests; i++) {
        for (nc_req_t *r = s_dests[i].head, *next; r; r = next) {
            next = r->next;
            if (r->handler >= 0) continue;
            list_remove(&s_dests[i].head, r);
            list_append(&gone, r);
        }
        trim_to_caps(&s_dests[i]);
    }
    s_started = true;
    nc_unlock();
    for (nc_req_t *r = gone, *next; r; r = next) {
        next = r->next;
        ESP_LOGW(TAG, "a request stored for %s/%s has no %s in this firmware - erased", r->dest_id, r->handler_id,
                 r->dest ? "handler" : "destination");
        forget_slot(r);
        req_free(r);
    }
    return start_task();
}

/* ── the auth context ──────────────────────────────────────────────────── */

static esp_err_t append(char **s, const char *sep, const char *a, const char *b)
{
    size_t have = *s ? strlen(*s) : 0;
    char *n = (char *)realloc(*s, have + strlen(sep) + strlen(a) + strlen(b) + 1);
    if (n == NULL) return ESP_ERR_NO_MEM;
    n[have] = 0;
    if (have) strcat(n, sep);
    strcat(strcat(n, a), b);
    *s = n;
    return ESP_OK;
}

static char *urlencode(const char *in)
{
    static const char hex[] = "0123456789ABCDEF";
    char *out = (char *)malloc(strlen(in) * 3 + 1);
    if (out == NULL) return NULL;
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)in; *p; p++) {
        if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') ||
            *p == '-' || *p == '_' || *p == '.' || *p == '~') {
            out[o++] = (char)*p;
        } else {
            out[o++] = '%';
            out[o++] = hex[*p >> 4];
            out[o++] = hex[*p & 15];
        }
    }
    out[o] = 0;
    return out;
}

esp_err_t net_client_auth_header(net_client_auth_t *a, const char *name, const char *value)
{
    if (!header_ok(name, value)) return ESP_ERR_INVALID_ARG;
    if (a->n_hdr >= (int)(sizeof(a->hdr) / sizeof(a->hdr[0]))) return ESP_ERR_NO_MEM;
    net_client_header_t *h = &a->hdr[a->n_hdr++];
    h->name = dup_s(name);
    h->value = dup_s(value);
    return h->name && h->value ? ESP_OK : ESP_ERR_NO_MEM;
}

esp_err_t net_client_auth_path_prefix(net_client_auth_t *a, const char *text)
{
    if (text[0] != '/') return ESP_ERR_INVALID_ARG; /* it would extend the host's name */
    return append(&a->prefix, "", text, "");
}

esp_err_t net_client_auth_query(net_client_auth_t *a, const char *name, const char *value)
{
    char *v = urlencode(value);
    if (v == NULL) return ESP_ERR_NO_MEM;
    esp_err_t err = append(&a->query, "&", name, "=");
    if (err == ESP_OK) err = append(&a->query, "", v, "");
    free(v);
    return err;
}

static void auth_free(net_client_auth_t *a)
{
    free(a->prefix);
    free(a->query);
    for (int i = 0; i < a->n_hdr; i++) {
        free((void *)a->hdr[i].name);
        free((char *)a->hdr[i].value);
    }
    memset(a, 0, sizeof(*a));
}

/* ── classification and backoff ────────────────────────────────────────── */

net_client_verdict_t net_client_classify_default(const net_client_response_t *r)
{
    int s = r->status;
    if (s >= 200 && s < 300) return NET_CLIENT_DONE;
    if (s == 408 || s == 429 || s >= 500) return NET_CLIENT_RETRY;
    if (s == 401 || s == 403) return NET_CLIENT_STOP;
    return NET_CLIENT_DROP;
}

/* The next wait in ms, up to a fifth earlier at random so devices
 * that lost the network together do not all come back together. */
static uint32_t next_backoff(uint32_t *cur_ms, const net_client_dest_cfg_t *c)
{
    uint32_t b = *cur_ms == 0 ? NC_BACKOFF_MIN_S * 1000u : *cur_ms * 2;
    if (b > c->backoff_max_s * 1000u) b = c->backoff_max_s * 1000u;
    *cur_ms = b;
    return b - esp_random() % (b / 5 + 1);
}

/* ── fixtures ──────────────────────────────────────────────────────────── */

/* A fixture's path against a request's: '*' takes any run of
 * characters a path segment or query value holds. */
static bool fixture_path_match(const char *pat, const char *path)
{
    while (*pat) {
        if (*pat == '*') {
            pat++;
            for (const char *p = path;; p++) {
                if (fixture_path_match(pat, p)) return true;
                if (*p == 0 || *p == '/' || *p == '?' || *p == '&' || *p == '=') return false;
            }
        }
        if (*pat++ != *path++) return false;
    }
    return *path == 0;
}

static void fixture_answer(const struct net_client_dest *d, const char *path, const nc_http_req_t *rq, nc_http_resp_t *rs)
{
    const net_client_fixture_t *f = d->cfg.fixtures, *end = f + d->cfg.n_fixtures;
    while (f < end && (f->method != rq->method || !fixture_path_match(f->path, path))) f++;
    /* `path` is without the auth prefix; a query's values can be a person's
     * own (a message, a place), so they are not logged. */
    int shape = (int)strcspn(path, "?");
    if (f == end) {
        ESP_LOGW(TAG, "fixture: %s has no canned answer for %.*s", d->id, shape, path);
        rs->err = ESP_ERR_NOT_FOUND;
        return;
    }
    ESP_LOGI(TAG, "fixture: %s %.*s -> %d", d->id, shape, path, f->status);
    const char *text = f->body ? f->body : "";
    size_t n = strlen(text);
    rs->err = f->status == 0 ? ESP_FAIL : ESP_OK;
    rs->status = f->status;
    rs->retry_after_s = f->retry_after_s;
    rs->truncated = n > rq->resp_max;
    rs->len = rs->truncated ? rq->resp_max : n;
    memcpy(rq->resp, text, rs->len);
}

/* ── HTTPS ─────────────────────────────────────────────────────────────── */

typedef struct {
    uint32_t retry_after_s;
    uint32_t timeout_ms;
    int64_t end; /* when the answer must be complete */
} answer_t;

/* The client's own timeout is for each read: each gets only the time left, so
 * a server that sends a little at a time cannot outlast the request's. */
static esp_err_t on_http_event(esp_http_client_event_t *e)
{
    if (e->event_id != HTTP_EVENT_ON_HEADER && e->event_id != HTTP_EVENT_ON_DATA) return ESP_OK;
    answer_t *a = (answer_t *)e->user_data;
    int64_t now = esp_timer_get_time();
    if (a->end == 0) a->end = now + (int64_t)a->timeout_ms * 1000;
    esp_http_client_set_timeout_ms(e->client, a->end > now + 1000 ? (int)((a->end - now) / 1000) : 1);
    if (e->event_id == HTTP_EVENT_ON_HEADER && strcasecmp(e->header_key, "Retry-After") == 0) {
        char *end = NULL;
        unsigned long v = strtoul(e->header_value, &end, 10);
        if (end != e->header_value && *end == 0) a->retry_after_s = (uint32_t)v;
    }
    return ESP_OK;
}

static esp_err_t exchange(esp_http_client_handle_t cl, const nc_http_req_t *rq, nc_http_resp_t *rs)
{
    for (size_t i = 0; i < rq->n_headers; i++) {
        esp_err_t err = esp_http_client_set_header(cl, rq->headers[i].name, rq->headers[i].value);
        if (err != ESP_OK) return err;
    }
    if (esp_http_client_open(cl, (int)rq->body_len) != ESP_OK) return ESP_FAIL;
    if (rq->body_len && esp_http_client_write(cl, rq->body, (int)rq->body_len) != (int)rq->body_len) return ESP_FAIL;
    int64_t len = esp_http_client_fetch_headers(cl);
    if (len < 0) return len == -ESP_ERR_HTTP_EAGAIN ? ESP_ERR_TIMEOUT : ESP_FAIL;
    rs->status = esp_http_client_get_status_code(cl);
    int n = esp_http_client_read(cl, rq->resp, (int)rq->resp_max);
    if (n < 0) return n == -ESP_ERR_HTTP_EAGAIN ? ESP_ERR_TIMEOUT : ESP_FAIL;
    rs->len = (size_t)n;
    char extra;
    if (rs->len == rq->resp_max && esp_http_client_read(cl, &extra, 1) > 0) rs->truncated = true;
    return rs->truncated || esp_http_client_is_complete_data_received(cl) ? ESP_OK : ESP_FAIL;
}

/* One request on a fresh connection. At most resp_max bytes of the answer are
 * read; a longer one is marked truncated and the rest is never read. */
static void http_request(const nc_http_req_t *rq, nc_http_resp_t *rs)
{
    static const esp_http_client_method_t methods[] = {
        HTTP_METHOD_GET, HTTP_METHOD_POST, HTTP_METHOD_PUT, HTTP_METHOD_PATCH, HTTP_METHOD_DELETE,
    };
    /* It prints a URL it cannot parse at ERROR, and the headers at DEBUG. */
    esp_log_level_set("HTTP_CLIENT", ESP_LOG_NONE);
    answer_t a = { .timeout_ms = rq->timeout_ms };
    esp_http_client_config_t c;
    memset(&c, 0, sizeof(c));
    c.url = rq->url;
    c.method = methods[rq->method];
    c.timeout_ms = (int)rq->timeout_ms;
    c.crt_bundle_attach = esp_crt_bundle_attach;
    c.buffer_size = NC_IO_BUF;
    c.buffer_size_tx = NC_IO_BUF;
    c.disable_auto_redirect = true;
    c.event_handler = on_http_event;
    c.user_data = &a;
    esp_http_client_handle_t cl = esp_http_client_init(&c);
    if (cl == NULL) {
        rs->err = ESP_ERR_NO_MEM;
        return;
    }
    rs->err = exchange(cl, rq, rs);
    rs->retry_after_s = a.retry_after_s;
    esp_http_client_close(cl);
    esp_http_client_cleanup(cl);
}

/* ── the task's work ───────────────────────────────────────────────────── */

static void deliver(nc_req_t *r, net_client_result_t *res)
{
    res->dest = r->dest;
    res->path = r->path;
    res->key = r->key;
    res->arg = r->arg;
    if (r->handler >= 0) s_handlers[r->handler].cfg.on_result(res, s_handlers[r->handler].cfg.ctx);
}

/* Takes r out of the queue for good and tells its handler. */
static void finish(nc_req_t *r, net_client_outcome_t outcome, esp_err_t err)
{
    nc_lock();
    r->in_flight = false;
    r->dest->in_flight = false;
    list_remove(&r->dest->head, r);
    nc_unlock();
    net_client_result_t res = { .outcome = outcome, .final = true, .verdict = NET_CLIENT_DROP, .err = err, .body = "" };
    deliver(r, &res);
    forget_slot(r);
    req_free(r);
}

static bool deliver_one_done(void)
{
    nc_lock();
    nc_req_t *r = s_done;
    if (r) list_remove(&s_done, r);
    nc_unlock();
    if (r == NULL) return false;
    net_client_result_t res = { .outcome = r->outcome, .final = true, .verdict = NET_CLIENT_DROP, .body = "" };
    deliver(r, &res);
    forget_slot(r);
    req_free(r);
    return true;
}

/* d's next request of this kind ready now, or NULL with *due lowered to when
 * one could be. Ordinary requests go in order; a long poll waits on its own.
 * Caller holds the lock. */
static nc_req_t *ready_in(struct net_client_dest *d, bool polls, int64_t now, int64_t *due)
{
    int64_t spaced = s_fixture ? 0 : d->last_start + (int64_t)d->cfg.min_interval_ms * 1000;
    int64_t gate = max64(max64(d->not_before, d->server_until), max64(d->held_until, spaced));
    for (nc_req_t *r = d->head; r; r = r->next) {
        if (!waiting(r) || r->long_poll != polls || r->handler < 0) continue;
        int64_t hold = d->hold[r->handler];
        if (hold > now) {
            if (hold < *due) *due = hold;
            continue;
        }
        int64_t at = polls ? max64(gate, r->not_before) : gate;
        if (at > now) {
            if (at < *due) *due = at;
            if (!polls) return NULL;
            continue;
        }
        return r;
    }
    return NULL;
}

/* The next request to send, marked in flight; NULL with *due lowered to the
 * earliest time one could be. Ordinary requests first; a long poll only when
 * none is ready anywhere. Caller holds the lock. */
static nc_req_t *pick(int64_t now, int64_t *due)
{
    for (int pass = 0; pass < 2; pass++) {
        for (int i = 0; i < s_n_dests; i++) {
            int idx = (s_rr + 1 + i) % s_n_dests;
            struct net_client_dest *d = &s_dests[idx];
            if (d->in_flight) continue;
            nc_req_t *r = ready_in(d, pass == 1, now, due);
            if (r == NULL) continue;
            r->in_flight = true;
            d->in_flight = true;
            d->last_start = now;
            s_rr = idx;
            return r;
        }
    }
    return NULL;
}

/* Caller holds the lock. */
static void release(nc_req_t *r)
{
    r->in_flight = false;
    r->dest->in_flight = false;
}

/* A failed attempt: wait before the next, the request's own wait for a long
 * poll so a failing poll does not hold back the sends. Caller holds the lock. */
static uint32_t back_off(nc_req_t *r, struct net_client_dest *d, int64_t now)
{
    uint32_t wait = next_backoff(r->long_poll ? &r->backoff_ms : &d->backoff_ms, &d->cfg);
    if (r->long_poll) r->not_before = now + (int64_t)wait * 1000;
    else d->not_before = now + (int64_t)wait * 1000;
    return (wait + 999) / 1000;
}

/* When a hold ends that this attempt asks for: `until`, unless a kick came
 * since the attempt started, when what the callbacks read, or the credential
 * the service refused, may be the old one. Caller holds the lock. */
static int64_t hold_until(const struct net_client_dest *d, uint32_t kicks, int64_t until)
{
    return d->kicks == kicks ? until : esp_timer_get_time() + NC_KICKED_RETRY_US;
}

/* kicks: the destination's count as the attempt starts. */
static void attempt(nc_req_t *r, int64_t now, uint32_t kicks)
{
    struct net_client_dest *d = r->dest;
    const net_client_handler_cfg_t *h = &s_handlers[r->handler].cfg;
    uint8_t *rec = NULL;
    const char *body = r->body;
    size_t body_len = r->body_len;
    /* What fails here for want of memory, or for a moment, fails the attempt
     * as the network would. */
    esp_err_t err = ESP_OK;
    const char *drop = NULL;  /* why it can never be sent */
    int64_t *hold = NULL;     /* what waits for a kick */

    if (body == NULL && r->slot >= 0) {
        size_t len = r->rec_len;
        nc_rec_t o;
        rec = (uint8_t *)malloc(len);
        err = rec ? nc_store_read(r->slot, rec, &len) : ESP_ERR_NO_MEM;
        if (err == ESP_OK && !rec_decode(rec, len, &o)) err = ESP_ERR_INVALID_RESPONSE;
        if (err == ESP_OK) {
            body = o.body;
            body_len = o.body_len;
        } else if (record_damaged(err)) {
            drop = "its record is gone or damaged";
        }
    }

    net_client_prep_t p = { .path = r->path, .body = body, .body_len = body_len, .arg = r->arg };
    if (err == ESP_OK && h->prepare) {
        err = h->prepare(&p, h->ctx);
        if (err == ESP_ERR_INVALID_STATE) hold = &d->hold[r->handler];
        else if (err != ESP_OK && err != ESP_ERR_NO_MEM) drop = esp_err_to_name(err);
    }
    const char *path = p.path_out ? p.path_out : r->path;
    if (p.body_out) {
        body = p.body_out;
        body_len = p.body_out_len;
    }

    net_client_auth_t a = { 0 };
    char *url = NULL;
    if (err == ESP_OK && d->cfg.auth) {
        err = d->cfg.auth(&a, d->cfg.auth_ctx);
        if (err == ESP_ERR_INVALID_STATE || err == ESP_ERR_INVALID_ARG) hold = &d->held_until;
    }
    if (err == ESP_OK) err = append(&url, "", d->cfg.base_url, a.prefix ? a.prefix : "");
    if (err == ESP_OK) err = append(&url, "", path, "");
    if (err == ESP_OK && a.query) err = append(&url, strchr(path, '?') ? "&" : "?", a.query, "");
    if (err == ESP_OK && !url_ok(url)) {
        err = ESP_ERR_INVALID_ARG;
        if (url_ok(path)) hold = &d->held_until; /* so it is the credential's */
        else drop = "its path holds a character a URL cannot carry";
    } else if (err == ESP_OK && strlen(url) - d->origin_len > NET_CLIENT_TARGET_MAX) {
        err = ESP_ERR_INVALID_SIZE;
        drop = "its URL is too long";
    }

    char *resp = NULL;
    nc_http_resp_t rs = { .err = err };
    if (err == ESP_OK) {
        net_client_header_t *hdrs = (net_client_header_t *)calloc(d->cfg.n_headers + (size_t)a.n_hdr + 1, sizeof(*hdrs));
        resp = (char *)malloc((size_t)r->resp_max + 1);
        rs.err = ESP_ERR_NO_MEM;
        if (hdrs && resp) {
            size_t n = 0;
            for (size_t i = 0; i < d->cfg.n_headers; i++) hdrs[n++] = d->cfg.headers[i];
            for (int i = 0; i < a.n_hdr; i++) hdrs[n++] = a.hdr[i];
            if (r->ctype) hdrs[n++] = (net_client_header_t){ "Content-Type", r->ctype };
            nc_http_req_t rq = { .method = r->method, .url = url, .headers = hdrs, .n_headers = n, .body = body,
                                 .body_len = body_len, .timeout_ms = r->timeout_ms ? r->timeout_ms : d->cfg.timeout_ms,
                                 .resp_max = r->resp_max, .resp = resp };
            rs.err = ESP_OK;
            if (s_fixture) fixture_answer(d, path, &rq, &rs);
            else http_request(&rq, &rs);
        }
        free(hdrs);
        if (rs.err != ESP_OK) rs.len = 0;
        if (resp) resp[rs.len] = 0;
    }
    auth_free(&a);
    free(url);
    free(p.path_out);
    free(p.body_out);
    free(rec);

    if (drop) {
        ESP_LOGW(TAG, "%s: a request is dropped: %s", d->id, drop);
        finish(r, NET_CLIENT_DROPPED, err);
        return;
    }
    if (hold) {
        if (hold == &d->held_until) {
            ESP_LOGW(TAG, "%s: %s - its requests wait until one is set", d->id,
                     err == ESP_ERR_INVALID_STATE ? "no credential yet" : "the credential cannot be sent as it is");
        }
        nc_lock();
        release(r);
        *hold = hold_until(d, kicks, NC_FOREVER);
        nc_unlock();
        return;
    }

    now = esp_timer_get_time();
    net_client_result_t res = { .http_status = rs.err == ESP_OK ? rs.status : 0, .err = rs.err,
                                .body = resp ? resp : "", .body_len = rs.len, .truncated = rs.truncated };
    net_client_verdict_t v;
    uint32_t ra = 0;
    if (rs.err != ESP_OK) {
        res.outcome = NET_CLIENT_NETWORK;
        v = r->once ? NET_CLIENT_DROP : NET_CLIENT_RETRY;
    } else {
        net_client_response_t view = { .status = rs.status, .body = res.body, .len = rs.len, .truncated = rs.truncated,
                                       .handler = s_handlers[r->handler].id, .long_poll = r->long_poll,
                                       .answered_fails = r->answered_fails };
        v = d->cfg.classify ? d->cfg.classify(&view, &ra, d->cfg.classify_ctx) : net_client_classify_default(&view);
        if (rs.retry_after_s > ra) ra = rs.retry_after_s;
        if (ra > 86400) ra = 86400;
        if (v == NET_CLIENT_RETRY && rs.status != 429) {
            if (r->answered_fails < UINT8_MAX) r->answered_fails++;
            /* A long poll is how the device listens: it backs off, never gives up. */
            if (r->answered_fails >= NC_MAX_ANSWERED_FAILS && !r->long_poll) v = NET_CLIENT_DROP;
        }
        if (r->once && (v == NET_CLIENT_RETRY || v == NET_CLIENT_HOLD)) v = NET_CLIENT_DROP;
        res.outcome = v == NET_CLIENT_DONE ? NET_CLIENT_OK : NET_CLIENT_REJECTED;
    }
    res.verdict = v;

    nc_lock();
    if (rs.err != ESP_OK) {
        if (!r->once) res.retry_in_s = back_off(r, d, now);
    } else if (v == NET_CLIENT_DONE) {
        if (r->long_poll) r->backoff_ms = 0;
        else d->backoff_ms = 0;
    } else if (v == NET_CLIENT_RETRY && ra) {
        d->server_until = now + (int64_t)ra * 1000000;
        res.retry_in_s = ra;
    } else if (v == NET_CLIENT_RETRY) {
        res.retry_in_s = back_off(r, d, now);
    } else if (v == NET_CLIENT_HOLD || v == NET_CLIENT_STOP) {
        res.retry_in_s = d->kicks == kicks ? d->cfg.stop_retry_s : NC_KICKED_RETRY_US / 1000000;
        *(v == NET_CLIENT_STOP ? &d->held_until : &d->hold[r->handler]) = now + (int64_t)res.retry_in_s * 1000000;
    }
    res.final = v == NET_CLIENT_DONE || v == NET_CLIENT_DROP || r->once;
    d->has_last = true;
    d->last_status = res.http_status;
    d->last_err = rs.err;
    release(r);
    if (res.final) list_remove(&d->head, r);
    nc_unlock();

    deliver(r, &res);
    free(resp);
    if (res.final) {
        forget_slot(r);
        req_free(r);
    }
}

/* One unit of work. false: nothing to do before *due_us (NC_FOREVER: until
 * woken). */
static bool step(int64_t *due_us)
{
    *due_us = NC_FOREVER;
    if (!s_started) return false;
    if (persist_one() || deliver_one_done()) return true;

    int64_t now = esp_timer_get_time();
    if (!s_fixture && !net_client_network_up()) {
        if (now + NC_NET_DOWN_RECHECK_US < *due_us) *due_us = now + NC_NET_DOWN_RECHECK_US;
        return false;
    }
    nc_lock();
    nc_req_t *r = pick(now, due_us);
    uint32_t kicks = r ? r->dest->kicks : 0;
    nc_unlock();
    if (r == NULL) return false;
    attempt(r, now, kicks);
    return true;
}

static void nc_task(void *arg)
{
    (void)arg;
    for (;;) {
        int64_t due;
        if (step(&due)) continue;
        TickType_t wait = portMAX_DELAY;
        if (due != NC_FOREVER) {
            int64_t ms = (due - esp_timer_get_time()) / 1000 + 1;
            if (ms < 1) ms = 1;
            if (ms > 60000) ms = 60000;
            wait = pdMS_TO_TICKS((uint32_t)ms);
        }
        ulTaskNotifyTake(pdTRUE, wait);
    }
}

static esp_err_t start_task(void)
{
    if (s_task != NULL) return ESP_OK;
    if (xTaskCreate(nc_task, "net_client", NC_TASK_STACK, NULL, NC_TASK_PRIO, &s_task) != pdPASS) {
        s_task = NULL;
        ESP_LOGE(TAG, "could not start its task - nothing will be sent");
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

/* ── console ───────────────────────────────────────────────────────────── */

static int status_cmd(int argc, char **argv)
{
    (void)argc; (void)argv;
    if (!s_inited) return 0;
    int64_t now = esp_timer_get_time();
    printf("network: %s\n", s_fixture ? "canned answers" : net_client_network_up() ? "up" : "down");
    nc_lock();
    for (int i = 0; i < s_n_dests; i++) {
        const struct net_client_dest *d = &s_dests[i];
        printf("%s: %d waiting, last ", d->id, count_waiting(d));
        if (!d->has_last) printf("none");
        else if (d->last_err != ESP_OK) printf("%s", esp_err_to_name(d->last_err));
        else printf("HTTP %d", d->last_status);
        int64_t until = max64(max64(d->not_before, d->server_until), d->held_until);
        for (const nc_req_t *r = d->head; r; r = r->next) {
            if (r->handler >= 0) until = max64(until, d->hold[r->handler]);
        }
        if (until == NC_FOREVER) printf(", waiting for a setting");
        else if (until > now) printf(", next in %ld s", (long)((until - now + 999999) / 1000000));
        printf("\n");
    }
    nc_unlock();
    return 0;
}

static int fixture_cmd(int argc, char **argv)
{
    if (argc != 2 || strcmp(argv[1], "on") != 0) {
        printf("usage: net-fixture on\n");
        return 1;
    }
    esp_err_t err = nc_store_fixture_ask();
    if (err != ESP_OK) {
        printf("net-fixture: %s\n", esp_err_to_name(err));
        return 1;
    }
    printf("restarting with canned answers, until the next restart\n");
    fflush(stdout);
    esp_restart();
}

static void register_commands(void)
{
    const struct { const char *command; const char *help; esp_console_cmd_func_t func; } cmds[] = {
        { "net-status",  "Each service the device talks to: waiting requests, the last answer, the next try", &status_cmd },
        { "net-fixture", "Restart with canned answers instead of the network, until the next restart: net-fixture on", &fixture_cmd },
    };
    for (size_t i = 0; i < sizeof(cmds) / sizeof(cmds[0]); i++) {
        esp_console_cmd_t c;
        memset(&c, 0, sizeof(c));
        c.command = cmds[i].command;
        c.help = cmds[i].help;
        c.func = cmds[i].func;
        esp_console_cmd_register(&c);
    }
}
