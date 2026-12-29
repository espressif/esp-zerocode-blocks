/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "app_logic.h"
#include "zc_test.h"

/* A test firmware's product code is its test cases: nothing runs until the
 * host asks for one. */
esp_err_t app_logic_init(void)
{
    zc_test_start();
    return ESP_OK;
}
