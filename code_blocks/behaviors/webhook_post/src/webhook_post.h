/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* behaviors/webhook_post — see its block.yml. */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "service_client_url.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    service_url_t url;        /* id, ns and key set by the caller */
    const char *body;
    const char *content_type;
    bool durable;
    bool is_bool;             /* {value} is written true or false */
} webhook_post_t;

esp_err_t webhook_post_init(webhook_post_t *w);
/* Queues one POST; safe from a param-bus callback. test: tried once, never
 * kept on flash, and its outcome printed. */
esp_err_t webhook_post_send(webhook_post_t *w, int64_t value, bool test);

#ifdef __cplusplus
}
#endif
