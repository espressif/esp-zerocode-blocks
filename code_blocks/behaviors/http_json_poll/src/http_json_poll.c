/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include <math.h>
#include <stdio.h>
#include <esp_log.h>
#include "http_json_poll.h"
#include "service_client_internal.h"

static const char *TAG = "http_json_poll";

#define ANSWER_MAX 4096

typedef struct {
    float value;
    bool has;
} reading_t;

static void on_result(const net_client_result_t *r, void *ctx)
{
    const http_json_poll_t *p = (const http_json_poll_t *)ctx;
    reading_t x = { 0 };
    if (r->outcome == NET_CLIENT_OK) {
        const service_extract_t f = { "value", p->json_path, SERVICE_FLOAT, offsetof(reading_t, value),
                                      offsetof(reading_t, has), 0 };
        uint32_t found = 0;
        svc_json_extract(r->body, r->body_len, &f, 1, &x, &found);
    }
    double n = round((double)x.value * p->scale);
    bool ok = x.has && n >= (double)p->min && n <= (double)p->max;
    const char *why = r->outcome != NET_CLIENT_OK ? esp_err_to_name(svc_outcome_err(r))
                      : !x.has ? "no number at the JSON path" : ok ? "read" : "the value does not fit its param";
    if (r->arg) {
        printf("%s: HTTP %d, %s\n", p->url.id, r->http_status, why);
        if (x.has) printf("  %s = %g\n", p->json_path, (double)x.value);
        svc_test_done(r->arg);
    } else if (!ok) {
        ESP_LOGW(TAG, "%s: HTTP %d, %s", p->url.id, r->http_status, why);
    }
    p->publish(ok, ok ? (int64_t)n : 0);
}

esp_err_t http_json_poll_init(http_json_poll_t *p)
{
    if (p->fixture_body) {
        p->fixture = (net_client_fixture_t){ .method = NET_CLIENT_GET, .path = "", .status = 200, .body = p->fixture_body };
        p->url.fixture = &p->fixture;
    }
    p->url.on_result = on_result;
    p->url.ctx = p;
    return service_url_register(&p->url);
}

esp_err_t http_json_poll_fetch(http_json_poll_t *p, bool test)
{
    net_client_request_t q = {
        .method = NET_CLIENT_GET,
        .key = test ? NULL : "poll",
        .once = test,
        .arg = test ? svc_test_begin() : NULL,
        .resp_max = ANSWER_MAX,
    };
    return service_url_submit(&p->url, &q);
}
