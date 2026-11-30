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

/**
 * A region on LVGL's top layer — over every screen, the card column and any
 * screen the product loads itself — that small objects share
 * (behaviors/display_widget, place: anchored). One per edge and alignment
 * along it, plus the centre: thirteen. A top/bottom/centre region is a row, a
 * left/right one a column, sized to what it holds, which sits in the order it
 * was added. Left/right start/end share their corner with top/bottom
 * start/end. Created on first use; hold the LVGL lock (the framework's setup
 * already does). NULL with no display, or when nothing in the product uses a
 * region.
 */
#define APP_DISPLAY_REGION_TOP    0
#define APP_DISPLAY_REGION_BOTTOM 1
#define APP_DISPLAY_REGION_LEFT   2
#define APP_DISPLAY_REGION_RIGHT  3
#define APP_DISPLAY_REGION_CENTER 4
#define APP_DISPLAY_ALIGN_START   0
#define APP_DISPLAY_ALIGN_CENTER  1
#define APP_DISPLAY_ALIGN_END     2
struct _lv_obj_t *app_display_region(int position, int align);

#ifdef __cplusplus
}
#endif
