/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "zc_svc_open_meteo.h"
#include "zc_test.h"

typedef struct {
    float latitude;
    float longitude;
} place_t;

/* Berlin: the place Open-Meteo's own examples use. */
static const place_t BERLIN = { 52.52f, 13.41f };
static const place_t SYDNEY = { -33.87f, 151.21f };

/* Every sign of both coordinates, a place far below zero, both poles and both
 * sides of the date line. pytest_open_meteo.py asks about the same places, in
 * this order. */
static const place_t AROUND_THE_GLOBE[] = {
    { -33.87f, 151.21f },
    { -34.61f, -58.38f },
    { 40.71f, -74.01f },
    { 62.03f, 129.73f },
    { -90.0f, 0.0f },
    { 90.0f, 0.0f },
    { 0.0f, -180.0f },
    { 0.0f, 180.0f },
};

#define CALLS 3

static SemaphoreHandle_t s_answered;
static struct {
    int times;
    esp_err_t err;
    zc_svc_open_meteo_current_t weather;
} s_call[CALLS];

static void on_current(esp_err_t err, const zc_svc_open_meteo_current_t *r, void *ctx)
{
    int call = (int)(intptr_t)ctx;
    s_call[call].times++;
    s_call[call].err = err;
    if (r) s_call[call].weather = *r;
    xSemaphoreGive(s_answered);
}

static void start(void)
{
    if (!s_answered) s_answered = xSemaphoreCreateCounting(CALLS, 0);
    while (xSemaphoreTake(s_answered, 0)) {
    }
    memset(s_call, 0, sizeof(s_call));
}

static void submit(int call, place_t place)
{
    TEST_ESP_OK(zc_svc_open_meteo_current(place.latitude, place.longitude, on_current, (void *)(intptr_t)call));
}

static void wait_for(int answers)
{
    for (int i = 0; i < answers; i++) {
        TEST_ASSERT_TRUE_MESSAGE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(45000)), "no answer in 45 s");
    }
}

static const zc_svc_open_meteo_current_t *ask(place_t place)
{
    start();
    submit(0, place);
    wait_for(1);
    return &s_call[0].weather;
}

static int values_in(const zc_svc_open_meteo_current_t *w)
{
    return w->has_temperature_c + w->has_humidity + w->has_feels_like_c + w->has_is_day + w->has_precipitation_mm +
           w->has_weather_code + w->has_wind_kmh + w->has_time;
}

static void is_weather(const zc_svc_open_meteo_current_t *w)
{
    TEST_ESP_OK(s_call[0].err);
    TEST_ASSERT_EQUAL(200, w->http_status);
    TEST_ASSERT_EQUAL(8, values_in(w));
    TEST_ASSERT_FLOAT_WITHIN(75.0f, -15.0f, w->temperature_c);
    TEST_ASSERT_FLOAT_WITHIN(80.0f, -20.0f, w->feels_like_c);
    TEST_ASSERT_LESS_OR_EQUAL(100, w->humidity);
    TEST_ASSERT_LESS_OR_EQUAL(1, w->is_day);
    TEST_ASSERT_LESS_OR_EQUAL(99, w->weather_code);
    TEST_ASSERT_TRUE(w->precipitation_mm >= 0 && w->wind_kmh >= 0);
    TEST_ASSERT_EQUAL(16, strlen(w->time));
}

/* `suffix` tells one place's values from the next one's. */
static void report(const zc_svc_open_meteo_current_t *w, const char *suffix)
{
    char key[32];
#define REPORT(name, fmt, value) \
    snprintf(key, sizeof(key), name "%s", suffix); \
    zc_test_report(key, fmt, value)
    REPORT("time", "%s", w->time);
    REPORT("temperature_c", "%.1f", w->temperature_c);
    REPORT("humidity", "%u", w->humidity);
    REPORT("feels_like_c", "%.1f", w->feels_like_c);
    REPORT("is_day", "%u", w->is_day);
    REPORT("precipitation_mm", "%.2f", w->precipitation_mm);
    REPORT("weather_code", "%u", w->weather_code);
    REPORT("wind_kmh", "%.1f", w->wind_kmh);
#undef REPORT
}

static void is_refused(const zc_svc_open_meteo_current_t *w)
{
    TEST_ASSERT_EQUAL(ESP_FAIL, s_call[0].err);
    TEST_ASSERT_EQUAL(400, w->http_status);
    TEST_ASSERT_EQUAL(0, values_in(w));
    TEST_ASSERT_EQUAL(1, s_call[0].times);
}

TEST_CASE("the current weather is read", "[open_meteo][host]")
{
    const zc_svc_open_meteo_current_t *w = ask(BERLIN);
    is_weather(w);
    TEST_ASSERT_EQUAL(1, s_call[0].times);
    report(w, "");
}

TEST_CASE("the weather is read around the globe", "[open_meteo][host]")
{
    for (size_t i = 0; i < sizeof(AROUND_THE_GLOBE) / sizeof(AROUND_THE_GLOBE[0]); i++) {
        char suffix[8];
        snprintf(suffix, sizeof(suffix), "_%u", (unsigned)i);
        const zc_svc_open_meteo_current_t *w = ask(AROUND_THE_GLOBE[i]);
        is_weather(w);
        report(w, suffix);
    }
}

TEST_CASE("a latitude off the globe is refused", "[open_meteo]")
{
    is_refused(ask((place_t){ 91.0f, BERLIN.longitude }));
    is_refused(ask((place_t){ -91.0f, BERLIN.longitude }));
}

TEST_CASE("a longitude off the globe is refused", "[open_meteo]")
{
    is_refused(ask((place_t){ BERLIN.latitude, 181.0f }));
    is_refused(ask((place_t){ BERLIN.latitude, -181.0f }));
}

TEST_CASE("a coordinate that is not a number is refused at once", "[open_meteo]")
{
    start();
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_open_meteo_current(NAN, BERLIN.longitude, on_current, NULL));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_open_meteo_current(BERLIN.latitude, NAN, on_current, NULL));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_open_meteo_current(INFINITY, BERLIN.longitude, on_current, NULL));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_ARG, zc_svc_open_meteo_current(BERLIN.latitude, -INFINITY, on_current, NULL));
    /* Refused before anything was queued: no callback follows. */
    TEST_ASSERT_FALSE(xSemaphoreTake(s_answered, pdMS_TO_TICKS(3000)));
    TEST_ASSERT_EQUAL(0, s_call[0].times);
}

TEST_CASE("a newer read of the same place replaces a waiting one", "[open_meteo]")
{
    start();
    /* The first holds the queue, so the second is still waiting when the third arrives. */
    submit(0, BERLIN);
    submit(1, SYDNEY);
    submit(2, SYDNEY);
    wait_for(3);
    vTaskDelay(pdMS_TO_TICKS(1000));

    for (int call = 0; call < CALLS; call++) {
        TEST_ASSERT_EQUAL_MESSAGE(1, s_call[call].times, "each callback runs exactly once");
    }
    TEST_ESP_OK(s_call[0].err);
    TEST_ASSERT_EQUAL(8, values_in(&s_call[0].weather));
    TEST_ASSERT_EQUAL(ESP_ERR_INVALID_STATE, s_call[1].err);
    TEST_ASSERT_EQUAL(0, values_in(&s_call[1].weather));
    TEST_ESP_OK(s_call[2].err);
    TEST_ASSERT_EQUAL(200, s_call[2].weather.http_status);
    TEST_ASSERT_EQUAL(8, values_in(&s_call[2].weather));
}
