/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "zc_http_mock.h"
#include "zc_svc_open_meteo.h"
#include "zc_test.h"

#define CURRENT(values) "{\"latitude\":52.52,\"longitude\":13.42,\"current\":{" values "}}"

/* What Open-Meteo answered on 2026-12-21 (fixtures/current.json), shortened. */
#define VALUES "\"time\":\"2026-12-21T18:30\",\"interval\":900,\"temperature_2m\":-0.3," \
               "\"relative_humidity_2m\":79,\"apparent_temperature\":-3.9,\"is_day\":0," \
               "\"precipitation\":0.00,\"weather_code\":0,\"wind_speed_10m\":6.4"
#define WEATHER CURRENT(VALUES)

/* The service's rate limit: two requests start at least this far apart. */
#define SPACING_MS 8640
/* The mock notes a request's start a moment after net_client does. */
#define SPACING_SLACK_MS 50

static const float LATITUDE = -33.87f, LONGITUDE = 151.21f;

static SemaphoreHandle_t s_answered;
static int s_times;
static esp_err_t s_err;
static zc_svc_open_meteo_current_t s_weather;

static void on_current(esp_err_t err, const zc_svc_open_meteo_current_t *r, void *ctx)
{
    s_times++;
    s_err = err;
    if (r) s_weather = *r;
    xSemaphoreGive(s_answered);
}

static void submit(void)
{
    if (!s_answered) s_answered = xSemaphoreCreateCounting(4, 0);
    s_times = 0;
    memset(&s_weather, 0, sizeof(s_weather));
    TEST_ESP_OK(zc_svc_open_meteo_current(LATITUDE, LONGITUDE, on_current, NULL));
}

static void ask(void)
{
    submit();
    TEST_ASSERT_TRUE_MESSAGE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(60000)), "no outcome in 60 s");
}

static int values_read(void)
{
    return s_weather.has_temperature_c + s_weather.has_humidity + s_weather.has_feels_like_c + s_weather.has_is_day +
           s_weather.has_precipitation_mm + s_weather.has_weather_code + s_weather.has_wind_kmh + s_weather.has_time;
}

static void is_the_weather(void)
{
    TEST_ESP_OK(s_err);
    TEST_ASSERT_EQUAL(200, s_weather.http_status);
    TEST_ASSERT_EQUAL(8, values_read());
    TEST_ASSERT_EQUAL_FLOAT(-0.3f, s_weather.temperature_c);
    TEST_ASSERT_EQUAL(79, s_weather.humidity);
    TEST_ASSERT_EQUAL_FLOAT(-3.9f, s_weather.feels_like_c);
    TEST_ASSERT_EQUAL(0, s_weather.is_day);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, s_weather.precipitation_mm);
    TEST_ASSERT_EQUAL(0, s_weather.weather_code);
    TEST_ASSERT_EQUAL_FLOAT(6.4f, s_weather.wind_kmh);
    TEST_ASSERT_EQUAL_STRING("2026-12-21T18:30", s_weather.time);
}

static int ms_between(int earlier, int later)
{
    return (int)((zc_http_mock_started_us(later) - zc_http_mock_started_us(earlier)) / 1000);
}

/* The outcome came once, after `requests` requests, and no more follow. */
static void settled_after(int requests)
{
    vTaskDelay(pdMS_TO_TICKS(SPACING_MS + 2000));
    TEST_ASSERT_EQUAL(1, s_times);
    TEST_ASSERT_EQUAL(requests, zc_http_mock_requests());
}

TEST_CASE("the request names the place, and every value is read", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = WEATHER } };
    zc_http_mock_script(script, 1);
    ask();
    is_the_weather();
    TEST_ASSERT_EQUAL(1, zc_http_mock_requests());

    float latitude = 0, longitude = 0;
    char rest[160] = "";
    TEST_ASSERT_EQUAL_MESSAGE(3, sscanf(zc_http_mock_url(0), "https://api.open-meteo.com/v1/forecast?latitude=%f&longitude=%f&%159s",
                                        &latitude, &longitude, rest), zc_http_mock_url(0));
    TEST_ASSERT_EQUAL_FLOAT(LATITUDE, latitude);
    TEST_ASSERT_EQUAL_FLOAT(LONGITUDE, longitude);
    TEST_ASSERT_EQUAL_STRING("current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,"
                             "weather_code,wind_speed_10m", rest);
}

TEST_CASE("a read with nobody to tell is still sent, and the next one is answered", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = WEATHER } };
    zc_http_mock_script(script, 1);
    TEST_ESP_OK(zc_svc_open_meteo_current(LATITUDE, LONGITUDE, NULL, NULL));
    vTaskDelay(pdMS_TO_TICKS(2000));
    TEST_ASSERT_EQUAL(1, zc_http_mock_requests());
    TEST_ASSERT_NOT_NULL(strstr(zc_http_mock_url(0), "/forecast?latitude=-33.8"));

    ask();
    is_the_weather();
    TEST_ASSERT_EQUAL(2, zc_http_mock_requests());
}

TEST_CASE("a server error is asked again, no sooner than the rate limit", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = {
        { .status = 500, .body = "{\"error\":true,\"reason\":\"internal\"}" },
        { .status = 503 },
        { .status = 200, .body = WEATHER },
    };
    zc_http_mock_script(script, 3);
    ask();
    is_the_weather();
    TEST_ASSERT_GREATER_OR_EQUAL(SPACING_MS - SPACING_SLACK_MS, ms_between(0, 1));
    TEST_ASSERT_GREATER_OR_EQUAL(SPACING_MS - SPACING_SLACK_MS, ms_between(1, 2));
    settled_after(3);
}

TEST_CASE("the wait a 429 asks for is kept", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = {
        { .status = 429, .body = "{\"error\":true,\"reason\":\"Too many requests\"}", .retry_after = "20" },
        { .status = 200, .body = WEATHER },
    };
    zc_http_mock_script(script, 2);
    ask();
    is_the_weather();
    TEST_ASSERT_INT_WITHIN(1500, 20500, ms_between(0, 1));
    settled_after(2);
}

TEST_CASE("a server that cannot be reached is asked again until it answers", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = {
        { .how = ZC_HTTP_MOCK_NO_CONNECTION },
        { .how = ZC_HTTP_MOCK_CUT, .status = 200, .body = WEATHER },
        { .status = 200, .body = WEATHER },
    };
    zc_http_mock_script(script, 3);
    ask();
    is_the_weather();
    settled_after(3);
}

TEST_CASE("nothing is sent with the network down, and the read is answered when it returns", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = WEATHER } };
    zc_http_mock_script(script, 1);
    zc_http_mock_network(false);
    submit();
    vTaskDelay(pdMS_TO_TICKS(12000));
    TEST_ASSERT_EQUAL(0, zc_http_mock_requests());
    TEST_ASSERT_EQUAL(0, s_times);

    zc_http_mock_network(true);
    TEST_ASSERT_TRUE_MESSAGE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(15000)), "no answer 15 s after the network returned");
    is_the_weather();
    TEST_ASSERT_EQUAL(1, zc_http_mock_requests());
}

TEST_CASE("a refusal is final and is not asked again", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 404, .body = "{\"error\":true,\"reason\":\"Not found\"}" } };
    zc_http_mock_script(script, 1);
    ask();
    TEST_ASSERT_EQUAL(ESP_FAIL, s_err);
    TEST_ASSERT_EQUAL(404, s_weather.http_status);
    TEST_ASSERT_EQUAL(0, values_read());
    settled_after(1);
}

TEST_CASE("an answer that is not JSON is reported, not read", "[open_meteo]")
{
    static const zc_http_mock_answer_t script[] = {
        { .status = 200, .body = "<html><body>Service temporarily unavailable</body></html>" },
        { .status = 200 },
        { .status = 200, .body = "{\"current\":{\"time\":\"2026-12-21T18:30\",\"temperature_2m\":-0.3,\"relative_hum" },
    };
    zc_http_mock_script(script, 3);
    for (int i = 0; i < 3; i++) {
        ask();
        TEST_ASSERT_EQUAL(ESP_ERR_INVALID_RESPONSE, s_err);
        TEST_ASSERT_EQUAL(200, s_weather.http_status);
        TEST_ASSERT_EQUAL(1, s_times);
    }
    /* What came before the answer broke off is kept. */
    TEST_ASSERT_EQUAL(2, values_read());
    TEST_ASSERT_EQUAL_FLOAT(-0.3f, s_weather.temperature_c);
    TEST_ASSERT_EQUAL(3, zc_http_mock_requests());
}

TEST_CASE("a value the answer lacks or misstates is absent, and the rest is read", "[open_meteo]")
{
    /* No wind; a null, a word for a number, a number out of the field's range. */
    static const zc_http_mock_answer_t script[] = { {
        .status = 200,
        .body = CURRENT("\"time\":\"2026-12-21T18:30\",\"temperature_2m\":null,\"relative_humidity_2m\":\"wet\","
                        "\"apparent_temperature\":-3.9,\"is_day\":1,\"precipitation\":0.25,\"weather_code\":300"),
    } };
    zc_http_mock_script(script, 1);
    ask();
    TEST_ESP_OK(s_err);
    TEST_ASSERT_FALSE(s_weather.has_temperature_c || s_weather.has_humidity || s_weather.has_weather_code || s_weather.has_wind_kmh);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, s_weather.temperature_c);
    TEST_ASSERT_EQUAL(0, s_weather.humidity);
    TEST_ASSERT_EQUAL(0, s_weather.weather_code);
    TEST_ASSERT_EQUAL(4, values_read());
    TEST_ASSERT_EQUAL_FLOAT(-3.9f, s_weather.feels_like_c);
    TEST_ASSERT_EQUAL(1, s_weather.is_day);
    TEST_ASSERT_EQUAL_FLOAT(0.25f, s_weather.precipitation_mm);
    TEST_ASSERT_EQUAL_STRING("2026-12-21T18:30", s_weather.time);
}

TEST_CASE("an answer longer than the service reads is cut", "[open_meteo]")
{
    /* The service reads 2048 bytes of an answer. */
    static char late[2600], early[2600];
    static char filler[2301];
    memset(filler, 'x', sizeof(filler) - 1);
    snprintf(late, sizeof(late), "{\"filler\":\"%s\",\"current\":{" VALUES "}}", filler);
    snprintf(early, sizeof(early), "{\"current\":{" VALUES "},\"filler\":\"%s\"}", filler);
    static const zc_http_mock_answer_t script[] = { { .status = 200, .body = late }, { .status = 200, .body = early } };
    zc_http_mock_script(script, 2);

    ask();
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_SIZE, s_err);
    TEST_ASSERT_EQUAL(0, values_read());

    /* Every value came before the cut, so the answer reads as whole. */
    ask();
    is_the_weather();
}

TEST_CASE("the server is silent", "[open_meteo][host]")
{
    static const zc_http_mock_answer_t script[] = { { .how = ZC_HTTP_MOCK_NO_ANSWER } };
    zc_http_mock_script(script, 1);
}

TEST_CASE("the server is overloaded", "[open_meteo][host]")
{
    static const zc_http_mock_answer_t script[] = { { .status = 503, .body = "{\"error\":true,\"reason\":\"overloaded\"}" } };
    zc_http_mock_script(script, 1);
}

TEST_CASE("the requests made are counted after a wait", "[open_meteo][host]")
{
    vTaskDelay(pdMS_TO_TICKS(SPACING_MS + 2000));
    zc_test_report("requests", "%d", zc_http_mock_requests());
}
