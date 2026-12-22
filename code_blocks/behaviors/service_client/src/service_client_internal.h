/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* Between service_client's own files and the blocks built on
 * service_client_url.h. */
#pragma once

#include "service_client.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    SVC_JSON_OK,         /* well formed, or every field seen before the rest was read */
    SVC_JSON_MALFORMED,  /* not JSON (a syntax error, or nesting deeper than SERVICE_CLIENT_JSON_DEPTH) */
    SVC_JSON_INCOMPLETE, /* ended inside the document: a cut answer */
} svc_json_status_t;

/* Reads each field's first value at its path in json[0..len) into `out` (a
 * zeroed result struct); *found gets a bit per field
 * whose value was taken. No allocation; the input need not be NUL-terminated. */
svc_json_status_t svc_json_extract(const char *json, size_t len, const service_extract_t *f, size_t n,
                                   void *out, uint32_t *found);

/* s[0..n) as the inside of a JSON string; out NULL: the length only. Invalid
 * UTF-8 becomes U+FFFD. */
size_t svc_json_escape(const char *s, size_t n, char *out);

/* What the typed callback gets for a final result. */
esp_err_t svc_outcome_err(const net_client_result_t *r);

/* A test command's wait for its answer: begin's value goes with the request;
 * done(it) once the outcome is printed; wait returns then, or after
 * SVC_TEST_WAIT_S says why the request is still queued. */
#define SVC_TEST_WAIT_S 30
void *svc_test_begin(void);
void svc_test_done(void *test);
void svc_test_wait(const char *cmd);

/* The credential: a value set at the console first, then device data.
 * ESP_ERR_NOT_FOUND when neither holds a non-empty one, ESP_ERR_INVALID_SIZE
 * when the one there does not fit `cap` with its NUL: never a part of it. */
esp_err_t svc_secret(const char *ns, const char *key, char *out, size_t cap);

#ifdef __cplusplus
}
#endif
