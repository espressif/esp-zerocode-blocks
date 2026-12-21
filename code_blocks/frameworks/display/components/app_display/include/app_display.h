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
#include "app_display_icons.h"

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

/**
 * Text at ANY pixel size, from the bundled Outfit typeface: an LVGL font for
 * lv_obj_set_style_text_font(). Regular for ordinary text; light for a large
 * readout (a 120-pixel clock is a font at 120, never a scaled label, an
 * lv_scale or a transform). Each size is made once (TinyTTF, some KB of RAM
 * a size) and kept, up to 12 sizes a weight; call on the LVGL task or under
 * lvgl_port_lock, like any lv_* call. Falls back to LVGL's default font if
 * the size cannot be made. lv_font_t without <lvgl.h>: the struct is
 * forward-declared so app_main.cpp can include this header.
 */
struct _lv_font_t;
const struct _lv_font_t *app_display_font(int px);
const struct _lv_font_t *app_display_font_light(int px);

/**
 * Icons at ANY pixel size, from Google's Material Symbols (Apache-2.0): an
 * LVGL font whose characters are the icons app_display_icons.h names
 * (APP_ICON_WIFI, APP_ICON_THERMOSTAT, APP_ICON_CHESS_KNIGHT, ...; included
 * below). An icon goes in a label of its own — lv_label_set_text(l,
 * APP_ICON_WIFI) with this font; the font has no letters. Outlined and filled
 * are the same shape, so a filled icon under an outlined one in another colour
 * makes a two-colour icon. Made and kept like app_display_font(), up to 8
 * sizes a style, same threading rule; falls back to LVGL's default font if a
 * size cannot be made. A style is linked into the image only if it is called.
 */
const struct _lv_font_t *app_display_icon_font(int px);
const struct _lv_font_t *app_display_icon_font_filled(int px);

#ifdef __cplusplus
}
#endif
