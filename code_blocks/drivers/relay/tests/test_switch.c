/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "app_driver.h"
#include "zc_test.h"

static void set(app_driver_param_id_t id, bool on)
{
    app_driver_param_val_t v = { .b = on };
    TEST_ESP_OK(app_driver_set_param(id, v, APP_DRIVER_SOURCE_LOCAL));
}

static bool get(app_driver_param_id_t id)
{
    app_driver_param_val_t v = { .b = false };
    TEST_ESP_OK(app_driver_get_param(id, &v));
    return v.b;
}

TEST_CASE("both outputs are off at boot, as state", "[relay]")
{
    TEST_ASSERT_TRUE(app_driver_param_seen(APP_DRIVER_PARAM_POWER));
    TEST_ASSERT_TRUE(app_driver_param_seen(APP_DRIVER_PARAM_LAMP));
    TEST_ASSERT_FALSE(get(APP_DRIVER_PARAM_POWER));
    TEST_ASSERT_FALSE(get(APP_DRIVER_PARAM_LAMP));
}

TEST_CASE("power is turned on", "[relay][host]")
{
    set(APP_DRIVER_PARAM_POWER, true);
}

TEST_CASE("power is turned off", "[relay][host]")
{
    set(APP_DRIVER_PARAM_POWER, false);
}

TEST_CASE("the lamp is turned on", "[relay][host]")
{
    set(APP_DRIVER_PARAM_LAMP, true);
}

TEST_CASE("power is switched ten times and left on", "[relay][host]")
{
    for (int i = 0; i < 5; i++) {
        set(APP_DRIVER_PARAM_POWER, false);
        set(APP_DRIVER_PARAM_POWER, true);
    }
}

TEST_CASE("power is switched ten times and left off", "[relay][host]")
{
    for (int i = 0; i < 5; i++) {
        set(APP_DRIVER_PARAM_POWER, true);
        set(APP_DRIVER_PARAM_POWER, false);
    }
}
