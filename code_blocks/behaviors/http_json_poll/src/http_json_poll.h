/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* behaviors/http_json_poll — see its block.yml. */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "service_client_url.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    service_url_t url;        /* id, ns and key set by the caller */
    const char *json_path;    /* a.b[0].c */
    double scale;
    int64_t min;              /* what the value param can hold; a reading outside is a failed one */
    int64_t max;
    const char *fixture_body; /* the answer in fixture mode, or NULL */
    void (*publish)(bool ok, int64_t value); /* after every attempt; value only when ok */
    net_client_fixture_t fixture; /* set by init */
} http_json_poll_t;

esp_err_t http_json_poll_init(http_json_poll_t *p);
/* Queues one GET, replacing one still waiting. test: tried once, on its own,
 * and its outcome printed. */
esp_err_t http_json_poll_fetch(http_json_poll_t *p, bool test);

#ifdef __cplusplus
}
#endif
