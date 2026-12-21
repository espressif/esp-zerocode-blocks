/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ESP ZeroCode AI - Display (LVGL) Framework
 *
 * BASE: No-op stub. Templates replace with the real LVGL implementation.
 */

#include "app_display.h"
#include <esp_log.h>

static const char *TAG = "app_display";

esp_err_t app_display_init(void)
{
    ESP_LOGI(TAG, "Display framework: stub (not active)");
    return ESP_OK;
}

/* The stub's: a display product's app_display.cpp is generated
 * (engine/src/frameworks/display.ts) and builds the regions there. */
struct _lv_obj_t *app_display_region(int position, int align)
{
    (void)position;
    (void)align;
    return NULL;
}

esp_err_t app_display_wait_ready(uint32_t timeout_ms)
{
    (void)timeout_ms;
    return ESP_ERR_NOT_SUPPORTED;
}

bool app_display_lock(uint32_t timeout_ms)
{
    (void)timeout_ms;
    return false;
}

void app_display_unlock(void)
{
}

/* No LVGL in the stub: the generated implementation makes the fonts. */
const struct _lv_font_t *app_display_font(int px)
{
    (void)px;
    return NULL;
}

const struct _lv_font_t *app_display_font_light(int px)
{
    (void)px;
    return NULL;
}
