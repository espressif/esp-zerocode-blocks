/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <esp_log.h>
#include "service_client_internal.h"
#include "webhook_post.h"

static const char *TAG = "webhook_post";

#define VALUE "{value}"

static void on_result(const net_client_result_t *r, void *ctx)
{
    const webhook_post_t *w = (const webhook_post_t *)ctx;
    const char *err = esp_err_to_name(svc_outcome_err(r));
    if (r->arg) {
        printf("%s: %s, HTTP %d\n", w->url.id, err, r->http_status);
        svc_test_done(r->arg);
    } else if (r->final && r->outcome != NET_CLIENT_OK) {
        ESP_LOGW(TAG, "%s: not delivered: %s, HTTP %d", w->url.id, err, r->http_status);
    }
}

esp_err_t webhook_post_init(webhook_post_t *w)
{
    static const net_client_fixture_t fixture = { .method = NET_CLIENT_POST, .path = "", .status = 204 };
    w->url.fixture = &fixture;
    w->url.on_result = on_result;
    w->url.ctx = w;
    return service_url_register(&w->url);
}

esp_err_t webhook_post_send(webhook_post_t *w, int64_t value, bool test)
{
    char num[24];
    if (w->is_bool) strcpy(num, value ? "true" : "false");
    else snprintf(num, sizeof(num), "%" PRId64, value);
    size_t cap = strlen(w->body) + sizeof(num);
    char *body = (char *)malloc(cap);
    if (body == NULL) return ESP_ERR_NO_MEM;
    const char *at = strstr(w->body, VALUE);
    int n = at ? snprintf(body, cap, "%.*s%s%s", (int)(at - w->body), w->body, num, at + strlen(VALUE))
               : snprintf(body, cap, "%s", w->body);
    net_client_request_t q = {
        .method = NET_CLIENT_POST,
        .body = body,
        .body_len = (size_t)n,
        .content_type = w->content_type,
        .durable = w->durable && !test,
        .once = test,
        .arg = test ? svc_test_begin() : NULL,
    };
    esp_err_t err = service_url_submit(&w->url, &q);
    free(body);
    if (err != ESP_OK) ESP_LOGW(TAG, "%s: not queued: %s", w->url.id, esp_err_to_name(err));
    return err;
}
