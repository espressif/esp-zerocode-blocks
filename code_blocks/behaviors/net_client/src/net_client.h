/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* behaviors/net_client — the HTTPS client every service block shares: one
 * task, one TLS session at a time, a queue per destination with coalescing
 * and durable requests, backoff, a rate limit, and a fixture mode. The rules
 * are in its block.yml; this says what each field and call means. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

/* A destination id, a handler id: stored with a durable request. */
#define NET_CLIENT_ID_MAX       15
/* A key longer than this is stored folded: its first bytes, '~' and a hash. */
#define NET_CLIENT_KEY_MAX      15
#define NET_CLIENT_RESP_DEFAULT 1024
#define NET_CLIENT_RESP_MAX     16384
/* A durable request's path, content type and body together. */
#define NET_CLIENT_DURABLE_MAX  1900
/* The path and query as sent (the base URL's path, an auth prefix, the
 * request's path, an auth query): a request whose URL is longer is dropped. */
#define NET_CLIENT_TARGET_MAX   768
/* A header's name and value together; a User-Agent has room for 128. */
#define NET_CLIENT_HEADER_MAX   960

typedef struct net_client_dest *net_client_dest_t;

typedef enum {
    NET_CLIENT_GET,
    NET_CLIENT_POST,
    NET_CLIENT_PUT,
    NET_CLIENT_PATCH,
    NET_CLIENT_DELETE,
} net_client_method_t;

/* What happens to a request after an answer. */
typedef enum {
    NET_CLIENT_DONE,  /* answered as hoped: it leaves the queue */
    NET_CLIENT_RETRY, /* try again after the backoff, or the wait the service asked for */
    NET_CLIENT_DROP,  /* this request can never succeed: it leaves the queue */
    NET_CLIENT_HOLD,  /* this handler's requests to this destination, waiting and later
                         ones, wait for net_client_kick() or stop_retry_s (a wrong
                         chat, a revoked grant) */
    NET_CLIENT_STOP,  /* the destination refuses us (bad credential): every request to it
                         waits for net_client_kick() or stop_retry_s */
} net_client_verdict_t;

/* An answer, as a classify callback sees it. */
typedef struct {
    int status;
    const char *body;       /* NUL-terminated, at most the request's resp_max bytes */
    size_t len;
    bool truncated;         /* the answer was longer than resp_max */
    const char *handler;    /* the request's handler id */
    bool long_poll;
    uint8_t answered_fails; /* earlier answers to this request that were retried (429 excluded) */
} net_client_response_t;

typedef net_client_verdict_t (*net_client_classify_fn)(const net_client_response_t *r,
                                                       uint32_t *retry_after_s, void *ctx);

/* 2xx DONE; 408, 429 and 5xx RETRY; 401 and 403 STOP; anything else DROP. */
net_client_verdict_t net_client_classify_default(const net_client_response_t *r);

/* The auth callback adds the credential to one attempt through these. What
 * goes through them is never logged, shown by net-status or written to flash. */
typedef struct net_client_auth net_client_auth_t;
esp_err_t net_client_auth_header(net_client_auth_t *a, const char *name, const char *value);
/* Inserted between the base URL and the request's path ("/bot<token>"). */
esp_err_t net_client_auth_path_prefix(net_client_auth_t *a, const char *text);
/* Appended to the query, the value percent-encoded ("key=<api key>"). */
esp_err_t net_client_auth_query(net_client_auth_t *a, const char *name, const char *value);

/* ESP_OK sends. ESP_ERR_INVALID_STATE, no credential yet, or
 * ESP_ERR_INVALID_ARG, one that cannot be sent: the destination waits for
 * net_client_kick(), as it does when the credential puts a space, a '#' or
 * anything but printable ASCII in the URL. Anything else fails this attempt
 * as a network failure would. */
typedef esp_err_t (*net_client_auth_fn)(net_client_auth_t *a, void *ctx);

typedef struct {
    const char *name;
    const char *value;
} net_client_header_t;

/* A canned answer, given in fixture mode instead of asking the network.
 * `path` matches a request's whole path; '*' in it matches any run of
 * characters other than '/', '?', '&' and '='. */
typedef struct {
    net_client_method_t method;
    const char *path;
    int status;               /* 0: no answer (a network failure) */
    uint32_t retry_after_s;
    const char *body;
} net_client_fixture_t;

/* Strings and arrays here must outlive the program (literals, statics). */
typedef struct {
    const char *id;                 /* stable: stored with durable requests */
    const char *base_url;           /* "https://api.telegram.org": a host name, an optional port and path;
                                       never a secret */
    uint32_t min_interval_ms;       /* the rate limit: least time between two requests' starts; 0 none */
    uint16_t max_waiting;           /* waiting requests beyond which submit refuses; 0 = 16 */
    uint16_t backoff_max_s;         /* the wait after a failure: 5 s, doubling up to this; 0 = 60 */
    uint32_t stop_retry_s;          /* after HOLD or STOP, try again after this long; 0 = 900 */
    uint32_t timeout_ms;            /* per request unless it says otherwise; 0 = 20000 */
    const net_client_header_t *headers; /* sent with every request (User-Agent); not Host, Content-Length,
                                       Transfer-Encoding or Connection */
    size_t n_headers;
    net_client_auth_fn auth;        /* optional */
    void *auth_ctx;
    net_client_classify_fn classify; /* optional: net_client_classify_default */
    void *classify_ctx;
    const net_client_fixture_t *fixtures; /* the first match answers, every time */
    size_t n_fixtures;
} net_client_dest_cfg_t;

typedef enum {
    NET_CLIENT_OK,       /* answered 2xx (or what classify called DONE) */
    NET_CLIENT_NETWORK,  /* no answer: no network, DNS, TLS, timeout */
    NET_CLIENT_REJECTED, /* the service answered with a refusal: see http_status */
    NET_CLIENT_REPLACED, /* a newer request with the same key took its place */
    NET_CLIENT_EVICTED,  /* the handler's queue was full and this one made room */
    NET_CLIENT_DROPPED,  /* refused by prepare, its body could not be read back, or it cannot be sent (its
                            URL is too long or holds a character a URL cannot carry) */
} net_client_outcome_t;

typedef struct {
    net_client_outcome_t outcome;
    bool final;               /* false: this attempt failed and the request will be tried again */
    net_client_verdict_t verdict;
    int http_status;          /* 0 when no answer came back */
    esp_err_t err;            /* why there was no answer (NET_CLIENT_NETWORK) */
    const char *body;         /* the answer, NUL-terminated, at most resp_max bytes */
    size_t body_len;
    bool truncated;
    uint32_t retry_in_s;      /* when not final: the wait before the next attempt, 0 unknown */
    net_client_dest_t dest;
    const char *path;
    const char *key;          /* "" when un-keyed */
    void *arg;
} net_client_result_t;

/* Just before each attempt: the request as submitted (a durable body read back
 * from flash); set path_out / body_out to malloc'd text to send instead
 * (net_client frees it).
 * ESP_OK sends; ESP_ERR_INVALID_STATE holds this handler's requests to this
 * destination until net_client_kick(); ESP_ERR_NO_MEM fails this attempt as a
 * network failure would; anything else drops this request
 * (NET_CLIENT_DROPPED). */
typedef struct {
    const char *path;
    const char *body;
    size_t body_len;
    void *arg;
    char *path_out;
    char *body_out;
    size_t body_out_len;
} net_client_prep_t;

typedef struct {
    const char *id;           /* stable: stored with durable requests */
    void (*on_result)(const net_client_result_t *r, void *ctx);
    esp_err_t (*prepare)(net_client_prep_t *p, void *ctx); /* optional */
    void *ctx;
    uint16_t max_waiting;     /* this handler's own requests per destination, the one in flight
                                 included; 0 no cap */
    bool evict_when_full;     /* at max_waiting: drop the oldest waiting keyed request, else the
                                 oldest waiting one */
} net_client_handler_cfg_t;

typedef struct {
    net_client_dest_t dest;
    net_client_method_t method;
    const char *path;         /* after base_url: "/..." or a query alone ("?wait=true"), percent-encoded;
                                 copied; never a secret */
    const void *body;         /* copied */
    size_t body_len;
    const char *content_type; /* copied */
    const char *key;          /* per destination and handler: one in flight, one waiting, newest wins */
    bool durable;             /* kept on flash across reboots; not with arg */
    bool long_poll;           /* sent only when nothing else to any destination is ready; one that
                                 becomes ready meanwhile waits for its answer */
    uint32_t delay_ms;        /* long poll only: not sent before this long after submit */
    bool once;                /* one attempt: a failure is final */
    const char *handler;      /* a registered handler id */
    void *arg;                /* handed back in the result */
    uint16_t resp_max;        /* answer bytes kept; 0 = NET_CLIENT_RESP_DEFAULT */
    uint32_t timeout_ms;      /* 0 = the destination's */
} net_client_request_t;

/* Callbacks (auth, classify, prepare, on_result) run on the net_client task
 * with no net_client lock held: they may call submit, kick and pending. Every
 * service waits while one runs, so none may block. */

/* Both idempotent; the block's own slots call them. Destinations and handlers
 * register between the two: at start, a durable request whose destination or
 * handler did not is erased. */
esp_err_t net_client_init(void);
esp_err_t net_client_start(void);

esp_err_t net_client_register(const net_client_dest_cfg_t *cfg, net_client_dest_t *out);
esp_err_t net_client_handler_register(const net_client_handler_cfg_t *cfg);

/* Never touches flash or the network (safe from a timer or a
 * param-bus callback). ESP_ERR_NO_MEM: the destination is full (max_waiting),
 * or the handler is and does not evict. */
esp_err_t net_client_submit(const net_client_request_t *req);

/* Call it only after a credential or setting changed: requests held for it
 * (and the backoff) are released. One made because of a 401, with the
 * credential still the same, would try it again for ever. A wait the service
 * asked for (Retry-After) still holds. */
void net_client_kick(net_client_dest_t dest);

/* Requests of `handler` (NULL: all) to dest, waiting or in flight. */
size_t net_client_pending(net_client_dest_t dest, const char *handler);

bool net_client_network_up(void);

/* This boot answers from the fixtures (net-fixture on), and a durable request
 * is kept in RAM only. Nothing learned from one may be stored
 * (a chat id, an offset, a token). */
bool net_client_fixture_mode(void);

#ifdef __cplusplus
}
#endif
