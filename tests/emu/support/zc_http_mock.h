/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * A scripted network, for a setup with `mocks: [http]`. The block under test
 * is unchanged: the linker hands its esp_http_client_* calls to this file
 * (--wrap, zc_http_mock.cmake), so every request it makes is answered from
 * the case's script and nothing leaves the device. For the answers a real
 * service cannot be asked to give: an outage, a refusal, a broken body.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    ZC_HTTP_MOCK_ANSWERS,       /* status and body come back */
    ZC_HTTP_MOCK_NO_CONNECTION, /* the server cannot be reached */
    ZC_HTTP_MOCK_NO_ANSWER,     /* connected, and nothing comes back in time */
    ZC_HTTP_MOCK_CUT,           /* the connection closes halfway through the body */
} zc_http_mock_how_t;

typedef struct {
    zc_http_mock_how_t how;
    int status;
    const char *body;        /* NULL: empty */
    const char *retry_after; /* its Retry-After header, NULL: none */
} zc_http_mock_answer_t;

/**
 * What the next requests get, in order; the last one also answers every
 * request after it. Kept by pointer, so the array and its strings outlive the
 * case's requests. Forgets the requests made so far. With no script a request
 * finds no server. Call it before the block is asked for anything.
 */
void zc_http_mock_script(const zc_http_mock_answer_t *answers, size_t n);

/** Whether the device has a network at all. Up when a case starts. */
void zc_http_mock_network(bool up);

/** The requests made since the script was set. */
int zc_http_mock_requests(void);

/** Request `i`'s URL ("" past the last), and when it started (esp_timer). */
const char *zc_http_mock_url(int i);
int64_t zc_http_mock_started_us(int i);

/** What the last request set a header to, NULL if it did not set it. */
const char *zc_http_mock_header(const char *name);

#ifdef __cplusplus
}
#endif
