/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* app_display_icon_font(): the outlined Material Symbols icons (Apache-2.0,
 * fonts/MaterialSymbols-Outlined.ttf, embedded by the CMakeLists). Alone in
 * this file so that a product which never calls it does not link the font. */

#include "app_display.h"
#include "icon_font_slots.h"

extern const uint8_t zc_icons_outlined_start[] asm("_binary_MaterialSymbols_Outlined_ttf_start");
extern const uint8_t zc_icons_outlined_end[]   asm("_binary_MaterialSymbols_Outlined_ttf_end");

extern "C" const lv_font_t *app_display_icon_font(int px)
{
    static icon_font_slot_t slots[ICON_FONT_SLOTS];
    return icon_font_at("Outlined", zc_icons_outlined_start,
                        (size_t)(zc_icons_outlined_end - zc_icons_outlined_start), px, slots);
}
