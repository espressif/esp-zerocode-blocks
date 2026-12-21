/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ESP ZeroCode AI - RainMaker Protocol Solution
 *
 * BASE: No-op stub. Templates replace with real RainMaker implementation.
 */

#include "app_rainmaker.h"
#include <esp_log.h>

static const char *TAG = "app_rainmaker";

esp_err_t app_rainmaker_init(void)
{
    ESP_LOGI(TAG, "RainMaker solution: stub (not active)");
    return ESP_OK;
}

bool app_rainmaker_prov_payload(char *out, size_t len)
{
    (void)out;
    (void)len;
    return false;
}
