/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "zc_http_mock.h"

#include <string.h>
#include <strings.h>

#include <esp_http_client.h>
#include <esp_netif.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>

#define LOG_MAX 16
#define URL_MAX 384

static const zc_http_mock_answer_t NO_SERVER = { .how = ZC_HTTP_MOCK_NO_CONNECTION };

static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static const zc_http_mock_answer_t *s_script;
static size_t s_script_len;
static bool s_down;
static int s_requests;
static struct {
    char url[URL_MAX];
    int64_t started_us;
} s_log[LOG_MAX];

/* The headers of the request being made, or of the last one made. */
#define HEADERS_MAX 8
static struct {
    char name[32];
    char value[64];
} s_headers[HEADERS_MAX];
static int s_n_headers;

/* One request at a time is all a client under test makes. */
static struct {
    const zc_http_mock_answer_t *answer;
    http_event_handle_cb on_event;
    void *user_data;
    size_t sent;
} s_client;

void zc_http_mock_script(const zc_http_mock_answer_t *answers, size_t n)
{
    taskENTER_CRITICAL(&s_mux);
    s_script = answers;
    s_script_len = n;
    s_requests = 0;
    taskEXIT_CRITICAL(&s_mux);
}

void zc_http_mock_network(bool up)
{
    s_down = !up;
}

int zc_http_mock_requests(void)
{
    return s_requests;
}

const char *zc_http_mock_url(int i)
{
    return i >= 0 && i < s_requests && i < LOG_MAX ? s_log[i].url : "";
}

int64_t zc_http_mock_started_us(int i)
{
    return i >= 0 && i < s_requests && i < LOG_MAX ? s_log[i].started_us : 0;
}

static size_t body_len(void)
{
    return s_client.answer->body ? strlen(s_client.answer->body) : 0;
}

esp_http_client_handle_t __wrap_esp_http_client_init(const esp_http_client_config_t *config)
{
    taskENTER_CRITICAL(&s_mux);
    int i = s_requests++;
    s_client.answer = s_script_len == 0 ? &NO_SERVER : &s_script[(size_t)i < s_script_len ? (size_t)i : s_script_len - 1];
    taskEXIT_CRITICAL(&s_mux);
    if (i < LOG_MAX) {
        strlcpy(s_log[i].url, config->url ? config->url : "", URL_MAX);
        s_log[i].started_us = esp_timer_get_time();
    }
    s_client.on_event = config->event_handler;
    s_client.user_data = config->user_data;
    s_client.sent = 0;
    s_n_headers = 0;
    return (esp_http_client_handle_t)&s_client;
}

const char *zc_http_mock_header(const char *name)
{
    for (int i = 0; i < s_n_headers; i++) {
        if (strcasecmp(s_headers[i].name, name) == 0) return s_headers[i].value;
    }
    return NULL;
}

esp_err_t __wrap_esp_http_client_set_header(esp_http_client_handle_t client, const char *key, const char *value)
{
    if (s_n_headers < HEADERS_MAX) {
        strlcpy(s_headers[s_n_headers].name, key, sizeof(s_headers[0].name));
        strlcpy(s_headers[s_n_headers].value, value, sizeof(s_headers[0].value));
        s_n_headers++;
    }
    return ESP_OK;
}

esp_err_t __wrap_esp_http_client_set_timeout_ms(esp_http_client_handle_t client, int timeout_ms)
{
    return ESP_OK;
}

esp_err_t __wrap_esp_http_client_open(esp_http_client_handle_t client, int write_len)
{
    return s_client.answer->how == ZC_HTTP_MOCK_NO_CONNECTION ? ESP_ERR_HTTP_CONNECT : ESP_OK;
}

int __wrap_esp_http_client_write(esp_http_client_handle_t client, const char *buffer, int len)
{
    return len;
}

int64_t __wrap_esp_http_client_fetch_headers(esp_http_client_handle_t client)
{
    const zc_http_mock_answer_t *a = s_client.answer;
    if (a->how == ZC_HTTP_MOCK_NO_ANSWER) return -ESP_ERR_HTTP_EAGAIN;
    if (a->retry_after && s_client.on_event) {
        esp_http_client_event_t e = {
            .event_id = HTTP_EVENT_ON_HEADER,
            .client = client,
            .user_data = s_client.user_data,
            .header_key = "Retry-After",
            .header_value = (char *)a->retry_after,
        };
        s_client.on_event(&e);
    }
    return (int64_t)body_len();
}

int __wrap_esp_http_client_get_status_code(esp_http_client_handle_t client)
{
    return s_client.answer->status;
}

int __wrap_esp_http_client_read(esp_http_client_handle_t client, char *buffer, int len)
{
    size_t whole = body_len();
    size_t served = s_client.answer->how == ZC_HTTP_MOCK_CUT ? whole / 2 : whole;
    size_t n = served - s_client.sent;
    if (n > (size_t)len) n = (size_t)len;
    if (n) memcpy(buffer, s_client.answer->body + s_client.sent, n);
    s_client.sent += n;
    return (int)n;
}

bool __wrap_esp_http_client_is_complete_data_received(esp_http_client_handle_t client)
{
    return s_client.sent == body_len();
}

esp_err_t __wrap_esp_http_client_close(esp_http_client_handle_t client)
{
    return ESP_OK;
}

esp_err_t __wrap_esp_http_client_cleanup(esp_http_client_handle_t client)
{
    return ESP_OK;
}

esp_err_t __wrap_esp_netif_get_ip_info(esp_netif_t *esp_netif, esp_netif_ip_info_t *ip_info)
{
    memset(ip_info, 0, sizeof(*ip_info));
    if (!s_down) ip_info->ip.addr = ESP_IP4TOADDR(10, 0, 2, 15);
    return ESP_OK;
}
