/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/*
 * Private to app_display: an embedded icon TTF made into an LVGL font at a
 * pixel size by TinyTTF, each size made once and kept (LVGL holds the pointer
 * for as long as an object uses it), up to ICON_FONT_SLOTS sizes a style.
 *
 * Each style lives in its own source file (app_display_icons.cpp,
 * app_display_icons_filled.cpp) on purpose: the component is a static
 * library, so a style nothing calls is never linked, and its font never
 * reaches flash. A product pays for the icons only when it draws them.
 */
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <esp_log.h>
#include <lvgl.h>

#define ICON_FONT_SLOTS 8

typedef struct {
    int px;
    lv_font_t *font;
} icon_font_slot_t;

static inline const lv_font_t *icon_font_at(const char *style, const uint8_t *data, size_t len, int px,
                                            icon_font_slot_t *slots)
{
    if (px < 8) px = 8;
    if (px > 400) px = 400;
    for (int i = 0; i < ICON_FONT_SLOTS; i++) {
        if (slots[i].font != NULL && slots[i].px == px) return slots[i].font;
    }
    for (int i = 0; i < ICON_FONT_SLOTS; i++) {
        if (slots[i].font != NULL) continue;
        slots[i].font = lv_tiny_ttf_create_data(data, len, px);
        if (slots[i].font == NULL) {
            ESP_LOGE("app_display", "%s icons at %d px: out of memory, using LVGL's default font", style, px);
            return lv_font_get_default();
        }
        slots[i].px = px;
        return slots[i].font;
    }
    ESP_LOGE("app_display", "%s icons at %d px: all %d sizes in use, using LVGL's default font", style, px,
             ICON_FONT_SLOTS);
    return lv_font_get_default();
}
