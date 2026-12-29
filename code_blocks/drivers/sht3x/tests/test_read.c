/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "app_driver.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "zc_test.h"

/* The setups poll every 500 ms. */
#define POLL_MS 500

/* An unchanged reading is not notified, but it still moves the param's write time. */
static int64_t written(void)
{
    return app_driver_param_written_us(APP_DRIVER_PARAM_ROOM_HUMIDITY);
}

/* The write time of the next reading after `since`, or 0 when none comes in 5 s. */
static int64_t next_reading(int64_t since)
{
    for (int i = 0; i < 500 && written() <= since; i++) {
        vTaskDelay(pdMS_TO_TICKS(10));
    }
    return written() > since ? written() : 0;
}

/* A read under way when this is called may have measured before the host
 * last changed the sensor, so the reading taken is the one after it. */
static void fresh_reading(int16_t *temp_x100, int16_t *rh_x100)
{
    int64_t under_way = next_reading(esp_timer_get_time());
    TEST_ASSERT_TRUE_MESSAGE(under_way && next_reading(under_way), "no reading in 5 s");
    app_driver_param_val_t t = {0}, h = {0};
    TEST_ESP_OK(app_driver_get_param(APP_DRIVER_PARAM_ROOM_TEMP, &t));
    TEST_ESP_OK(app_driver_get_param(APP_DRIVER_PARAM_ROOM_HUMIDITY, &h));
    *temp_x100 = t.i16;
    *rh_x100 = h.i16;
}

TEST_CASE("the sensor is read", "[sht3x]")
{
    int16_t t, h;
    fresh_reading(&t, &h);
    /* What the sht31 part measures until the host changes it: 22.5 C, 45 %RH. */
    TEST_ASSERT_INT16_WITHIN(2, 2250, t);
    TEST_ASSERT_INT16_WITHIN(2, 4500, h);
}

TEST_CASE("a steady reading keeps arriving", "[sht3x]")
{
    int16_t t1, h1, t2, h2;
    fresh_reading(&t1, &h1);
    fresh_reading(&t2, &h2);
    TEST_ASSERT_EQUAL_INT16(t1, t2);
    TEST_ASSERT_EQUAL_INT16(h1, h2);
}

TEST_CASE("readings arrive at the poll interval", "[sht3x]")
{
    int64_t first = next_reading(esp_timer_get_time());
    TEST_ASSERT_TRUE_MESSAGE(first, "no reading in 5 s");
    int64_t last = first;
    for (int i = 0; i < 4; i++) {
        last = next_reading(last);
        TEST_ASSERT_TRUE_MESSAGE(last, "the readings stopped");
    }
    TEST_ASSERT_INT_WITHIN(POLL_MS / 5, POLL_MS, (int)((last - first) / 4000));
}

TEST_CASE("a fresh reading is reported", "[sht3x][host]")
{
    int16_t t, h;
    fresh_reading(&t, &h);
    zc_test_report("temp_x100", "%d", t);
    zc_test_report("rh_x100", "%d", h);
}

TEST_CASE("no reading arrives and the last one is kept", "[sht3x][host]")
{
    app_driver_param_val_t before = {0}, after = {0};
    TEST_ESP_OK(app_driver_get_param(APP_DRIVER_PARAM_ROOM_TEMP, &before));
    /* One poll may have been under way when the sensor went. */
    vTaskDelay(pdMS_TO_TICKS(2 * POLL_MS));
    int64_t since = written();
    vTaskDelay(pdMS_TO_TICKS(6 * POLL_MS));
    TEST_ASSERT_TRUE_MESSAGE(written() == since, "a reading arrived");
    TEST_ESP_OK(app_driver_get_param(APP_DRIVER_PARAM_ROOM_TEMP, &after));
    TEST_ASSERT_EQUAL_INT16(before.i16, after.i16);
}

TEST_CASE("no reading has been published since boot", "[sht3x][host]")
{
    vTaskDelay(pdMS_TO_TICKS(6 * POLL_MS));
    TEST_ASSERT_FALSE(app_driver_param_seen(APP_DRIVER_PARAM_ROOM_TEMP));
    TEST_ASSERT_FALSE(app_driver_param_seen(APP_DRIVER_PARAM_ROOM_HUMIDITY));
    TEST_ASSERT_TRUE_MESSAGE(written() == 0, "a reading arrived");
}
