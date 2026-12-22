/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* behaviors/service_client — runs the endpoint tables the engine generates
 * from service files (SERVICE_SPEC.md). Product code never calls this header:
 * it calls the typed functions in zc_svc_<id>.h. */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <esp_err.h>
#include "net_client.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Longest credential read from device data, in bytes. */
#define SERVICE_CLIENT_SECRET_MAX 512
/* Most arguments a call takes, and values it reads from an answer. */
#define SERVICE_CLIENT_ARGS_MAX 16
#define SERVICE_CLIENT_EXTRACT_MAX 32
/* Longest word sent before a credential, its space included ("Bearer "). */
#define SERVICE_CLIENT_PREFIX_MAX 16
/* Services one image registers. */
#define SERVICE_CLIENT_MAX        4
/* JSON nesting the extractor follows; deeper is a malformed answer. */
#define SERVICE_CLIENT_JSON_DEPTH 32
/* The handler every call that is not kept on flash goes through. */
#define SERVICE_CLIENT_HANDLER    "svc"

typedef enum {
    SERVICE_BOOL,
    SERVICE_U8,
    SERVICE_U32,
    SERVICE_I64,
    SERVICE_FLOAT,
    SERVICE_STRING,
} service_type_t;

typedef union {
    bool b;
    uint32_t u;
    int64_t l;
    float f;
    const char *s;
} service_arg_value_t;

typedef struct {
    const char *name;
    service_type_t type;
    uint16_t max;             /* a string's longest value in bytes; longer is refused */
} service_arg_t;

/* One member of a flat JSON body: the argument at index arg. */
typedef struct {
    const char *key;
    uint8_t arg;
} service_body_t;

/* One value read from an answer. A value that is absent, null, of the wrong
 * type or out of range leaves the field at 0, false or "" and its has_ flag
 * false; a string longer than its field is cut at a whole UTF-8 character. */
typedef struct {
    const char *name;
    const char *path;         /* a.b[0].c */
    service_type_t type;
    uint16_t offset;          /* of the value in the result struct */
    uint16_t has_offset;      /* of its bool has_<name> */
    uint16_t size;            /* a string's buffer, NUL included */
} service_extract_t;

/* An answer rule: first match wins, then net_client_classify_default. */
typedef struct {
    uint16_t status_min;      /* 0: any status */
    uint16_t status_max;
    const char *body;         /* a substring the answer must hold, or NULL */
    net_client_verdict_t verdict;
    uint32_t retry_after_s;   /* a fixed wait, 0 none */
    const char *retry_after_path; /* seconds at this path of the answer, or NULL */
} service_rule_t;

/* A typed callback, held as one function-pointer type; the endpoint's
 * deliver turns it back into its own type and calls it with that. */
typedef void (*service_fn_t)(void);
typedef void (*service_deliver_t)(service_fn_t cb, esp_err_t err, const void *result, void *ctx);

/* Where a durable endpoint's results go: set by product code, read on the
 * net_client task. */
typedef struct {
    service_fn_t cb;
    void *ctx;
} service_hook_t;

typedef struct {
    const char *name;
    net_client_method_t method;
    const char *path;         /* {0}, {1}…: the arguments, percent-encoded */
    const service_arg_t *args;
    uint8_t n_args;
    const service_body_t *body;
    uint8_t n_body;
    const service_extract_t *extract;
    uint8_t n_extract;
    uint16_t result_size;     /* the result struct: int http_status first */
    const void *empty;        /* a result struct, all zero: what a callback gets when there is
                                 no memory for its own */
    service_deliver_t deliver;
    uint16_t resp_max;
    bool durable;
    const char *handler;      /* durable: its own handler id */
    service_hook_t *hook;     /* durable: its results */
} service_endpoint_t;

typedef enum {
    SERVICE_AUTH_NONE,
    SERVICE_AUTH_HEADER,      /* name: prefix + secret */
    SERVICE_AUTH_QUERY,       /* name=prefix + secret, percent-encoded */
    SERVICE_AUTH_URL_SECRET,  /* the secret is the rest of the URL after base_url */
} service_auth_type_t;

typedef struct {
    service_auth_type_t type;
    const char *name;
    const char *prefix;       /* up to 15 letters and at most one space, or NULL */
    const char *key;          /* the device data key holding the secret */
    const char *cut_after;    /* url_secret: a whole URL is cut to what follows this */
} service_auth_t;

typedef struct {
    net_client_dest_t dest;
    bool ready;
} service_state_t;

typedef struct {
    const char *id;           /* the destination id */
    const char *name;
    const char *base_url;
    const char *ns;           /* device data namespace, NULL none */
    const char *const *keys;  /* its keys, settable with svc-set */
    size_t n_keys;
    uint32_t min_interval_ms;
    uint32_t stop_retry_s;
    const net_client_header_t *headers;
    size_t n_headers;
    service_auth_t auth;
    uint16_t url_room;        /* what a URL credential may add, encoded: what base_url and
                               * the longest path leave of NET_CLIENT_TARGET_MAX */
    const service_rule_t *rules;
    size_t n_rules;
    const service_endpoint_t *endpoints;
    size_t n_endpoints;
    const net_client_fixture_t *fixtures;
    size_t n_fixtures;
    service_state_t *state;
} service_def_t;

/* The block's own init: the shared handler and svc-set. */
esp_err_t service_client_init(void);

/* A generated service's init: its destination, handlers and fixtures. */
esp_err_t service_client_register(const service_def_t *def);

/* Builds the request from row `ep` and the arguments, and submits it. cb
 * (NULL: nobody is told) runs once on the net_client task with the final
 * outcome. ESP_ERR_INVALID_STATE before the service is registered,
 * ESP_ERR_INVALID_ARG for a NULL string, a non-finite number, or a path
 * segment that comes out empty, `.` or `..`, ESP_ERR_INVALID_SIZE for a string over its max; otherwise what
 * net_client_submit returns. */
esp_err_t service_client_call(const service_def_t *def, size_t ep, const service_arg_value_t *args,
                              service_fn_t cb, void *ctx);

/* A durable endpoint's results, from now on. */
void service_client_on_result(const service_def_t *def, size_t ep, service_fn_t cb, void *ctx);

/* <id>-test: calls row `ep` once with arguments parsed from argv and prints
 * the raw answer and each extracted value. */
int service_client_test_cmd(const service_def_t *def, size_t ep, int argc, char **argv);
esp_err_t service_client_add_command(const char *name, const char *help, int (*fn)(int argc, char **argv));

#ifdef __cplusplus
}
#endif
