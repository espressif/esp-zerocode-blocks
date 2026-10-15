/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ESP ZeroCode AI - Display (LVGL) Framework
 *
 * BASE: No-op stub. The generator replaces app_display.cpp with the real
 * implementation when the product has device-type bindings.
 */

#pragma once

#include <stdbool.h>
#include <stdint.h>

#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t app_display_init(void);

/**
 * Called on EVERY touch of the screen, wherever it lands — before any object
 * sees it, so a full-screen object cannot swallow it. Define it in product
 * code to wake a dimmed backlight or switch views. Runs on the LVGL task with
 * the LVGL lock held: call lv_* directly, never lvgl_port_lock, never block.
 * The default does nothing.
 */
void app_display_on_touch(void);

/** Wait until the panel is up and the framework's cards are built — the point
 *  after which product code may add to the screen. ESP_OK, ESP_ERR_TIMEOUT, or
 *  ESP_ERR_NOT_SUPPORTED when the product has no display or its setup failed. */
esp_err_t app_display_wait_ready(uint32_t timeout_ms);

/** Take / give back the LVGL lock. Every LVGL call from outside the LVGL task
 *  must hold it. timeout_ms 0 waits forever. */
bool app_display_lock(uint32_t timeout_ms);
void app_display_unlock(void);

/* OWNING THE SCREEN. The framework's cards live on the display's first screen
 * and keep pointers to their widgets for parameter updates. Never clean or
 * delete that screen or its children. A product that wants the whole panel
 * (a viewfinder, a splash) creates its own screen — lv_obj_create(NULL) — and
 * shows it with lv_screen_load(); the cards stay alive underneath and the
 * product can switch back to them. */

#ifdef __cplusplus
}
#endif
