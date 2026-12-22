/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* A net_client destination at a URL the device's owner entered (their own
 * webhook or API), for behaviors/webhook_post and behaviors/http_json_poll.
 * All of the URL after the host is treated as a secret. */
#pragma once

#include "net_client.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    /* Set before service_url_register; strings must outlive the program. */
    const char *id;      /* the destination's and its result handler's: up to 15 characters, with a '.',
                            which no service's id has */
    const char *ns;      /* the device data holding the whole URL */
    const char *key;
    const net_client_fixture_t *fixture; /* one canned answer with path "", or NULL */
    void (*on_result)(const net_client_result_t *r, void *ctx);
    void *ctx;
    /* Set by it. */
    net_client_dest_t dest;
    char *tail;
} service_url_t;

/* Reads the URL, once: a new one needs a restart. Without one that starts
 * with https:// nothing is registered and every submit fails; in fixture mode
 * none is needed. */
esp_err_t service_url_register(service_url_t *u);

/* net_client_submit of *q with dest, path and handler filled in. */
esp_err_t service_url_submit(const service_url_t *u, net_client_request_t *q);

/* The rest of a <prefix>-test command, given what submitting its request
 * returned: its wait for the answer, and its exit code. */
int service_url_test_wait(const service_url_t *u, const char *cmd, esp_err_t err);

#ifdef __cplusplus
}
#endif
