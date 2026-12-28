/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <esp_log.h>
#include "service_client_internal.h"
#include "service_client_url.h"

static const char *TAG = "service_url";

/* The part after the host goes in as a credential, so net_client never logs
 * it or writes it to flash; the request's own path is then nothing at all. */
static esp_err_t add_tail(net_client_auth_t *a, void *ctx)
{
    return net_client_auth_path_prefix(a, ((const service_url_t *)ctx)->tail);
}

static esp_err_t empty_path(net_client_prep_t *p, void *ctx)
{
    (void)ctx;
    p->path_out = (char *)calloc(1, 1);
    return p->path_out ? ESP_OK : ESP_ERR_NO_MEM;
}

esp_err_t service_url_register(service_url_t *u)
{
    char *url = (char *)calloc(1, SERVICE_CLIENT_SECRET_MAX);
    if (url == NULL) return ESP_ERR_NO_MEM;
    esp_err_t err = svc_secret(u->ns, u->key, url, SERVICE_CLIENT_SECRET_MAX);
    if (err != ESP_OK && net_client_fixture_mode()) {
        strcpy(url, "https://fixture.invalid/");
        err = ESP_OK;
    }
    if (err == ESP_OK && strncmp(url, "https://", 8) != 0) err = ESP_ERR_INVALID_ARG;
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "%s: device data %s/%s holds no https:// URL of up to %d bytes - nothing is sent", u->id, u->ns,
                 u->key, SERVICE_CLIENT_SECRET_MAX - 1);
        free(url);
        return err;
    }
    char *path = url + 8 + strcspn(url + 8, "/?#");
    /* A fragment is never sent. A query with no path before it
     * (https://host?key=1) asks for "/?key=1": the tail must start with '/',
     * or net_client refuses it and every request waits for ever. */
    path[strcspn(path, "#")] = 0;
    size_t tail_len = strlen(path) + 2;
    u->tail = (char *)malloc(tail_len);
    if (u->tail) snprintf(u->tail, tail_len, "%s%s", *path == '/' ? "" : "/", path);
    *path = 0;
    net_client_dest_cfg_t d = { .id = u->id, .base_url = url, .auth = add_tail, .auth_ctx = u,
                                .fixtures = u->fixture, .n_fixtures = u->fixture ? 1 : 0 };
    net_client_handler_cfg_t h = { .id = u->id, .on_result = u->on_result, .prepare = empty_path, .ctx = u->ctx };
    err = u->tail ? net_client_handler_register(&h) : ESP_ERR_NO_MEM;
    if (err == ESP_OK) err = net_client_register(&d, &u->dest);
    if (err != ESP_OK) ESP_LOGE(TAG, "%s: %s - nothing is sent", u->id, esp_err_to_name(err));
    return err;
}

esp_err_t service_url_submit(const service_url_t *u, net_client_request_t *q)
{
    if (u->dest == NULL) return ESP_ERR_INVALID_STATE;
    q->dest = u->dest;
    q->path = "/";
    q->handler = u->id;
    return net_client_submit(q);
}

int service_url_test_wait(const service_url_t *u, const char *cmd, esp_err_t err)
{
    if (u->dest == NULL) {
        printf("%s: nothing is sent: no usable https:// URL in device data %s/%s at start (see the log)\n", cmd, u->ns, u->key);
        return 1;
    }
    if (err != ESP_OK) {
        printf("%s: %s\n", cmd, esp_err_to_name(err));
        return 1;
    }
    svc_test_wait(cmd);
    return 0;
}
