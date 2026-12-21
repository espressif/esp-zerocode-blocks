// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

import type { RenderedInstance } from '../types.js'
import { collectSlot, indentText, unwrapInitBody } from '../generator-common.js'
import type { FrameworkGlue, GeneratedFile } from './glue.js'
import { assertSceneComposable, sceneFiles } from './display-scene.js'

/**
 * app_display.cpp — the LVGL touchscreen UI framework.
 *
 * Inverted binding like audio's: device types contribute a CARD (widgets +
 * event wiring) via display_widget_create, and param changes flow back into
 * widgets via display_driver_cb_cases.
 *
 * Lock discipline is centralized: the whole driver_cb case switch runs under
 * lvgl_port_lock (param-bus notifications arrive off the LVGL task). Widget
 * event callbacks run ON the LVGL task and must not lock. Slot code never
 * locks — a nested lock would deadlock.
 *
 * The panel is an instance block: its display_node_init creates the LVGL
 * display and assigns s_disp (framework blocks carry no cfg, so pins cannot
 * live here). A missing panel block is a loud init failure, not a blank
 * screen.
 *
 * Objects that are not cards — over everything, on LVGL's top layer — come
 * from display_layer_create, built after the cards. Only a card brings the
 * card column, so a product whose display carries just those keeps its screen
 * to itself.
 */
export function genAppDisplayCpp(rendered: RenderedInstance[]): string {
  // The shared regions exist only when something in the product asks for one;
  // otherwise the framework puts nothing on the top layer.
  const regions = rendered.some(r => Object.values(r.slots).some(s => typeof s === 'string' && s.includes('app_display_region(')))
  const usedName = new Set<string>()
  const uniqueName = (r: RenderedInstance): string => {
    const slug = (r.prefix || r.block.id.split('/').pop() || 'card').toLowerCase().replace(/[^a-z0-9_]/g, '_')
    let name = slug
    for (let n = 2; usedName.has(name); n++) name = `${slug}_${n}`
    usedName.add(name)
    return name
  }
  const cardFns: string[] = []
  const cardCalls: string[] = []
  const layerFns: string[] = []
  const layerCalls: string[] = []
  for (const r of rendered) {
    const card = (r.slots['display_widget_create'] ?? '').trim()
    const layer = (r.slots['display_layer_create'] ?? '').trim()
    if (!card && !layer) continue
    const name = uniqueName(r)
    if (card) {
      cardFns.push(`static void zc_${name}_display_card_init(lv_obj_t *parent)\n{\n${indentText(unwrapInitBody(r.slots['display_widget_create']!), 4)}\n}`)
      cardCalls.push(`    zc_${name}_display_card_init(col);`)
    }
    if (layer) {
      layerFns.push(`static void zc_${name}_display_layer_init(void)\n{\n${indentText(unwrapInitBody(r.slots['display_layer_create']!), 4)}\n}`)
      layerCalls.push(`        zc_${name}_display_layer_init();`)
    }
  }
  return `#include "app_display.h"
#include "app_driver.h"
#include "app_config.h"

#include <stdio.h>
#include <stdlib.h>
#include <esp_log.h>
// The emitted display_setup_task uses the FreeRTOS task API directly, so this
// file must include it itself. It used to arrive transitively via
// esp_lvgl_port.h, which is exactly the include-by-luck that broke seven
// sensor blocks when driver/i2c.h went away — a panel whose own includes do
// not pull FreeRTOS (the MIPI EK79007 does not) then fails on xTaskCreate.
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <lvgl.h>
#include <esp_lvgl_port.h>
${collectSlot(rendered, 'display_includes')}

static const char *TAG = "app_display";

static app_driver_handle_t s_handle = 0;

#if ZC_OUTFIT_EMBEDDED
/* Text at any size: the bundled Outfit typeface (OFL, two weights embedded by
 * the component's CMakeLists), rendered by LVGL's TinyTTF at the pixel size
 * asked for. Each size is made once and kept — LVGL holds the pointer for as
 * long as an object uses it — up to ZC_FONT_SLOTS sizes a weight. Call on the
 * LVGL task or under lvgl_port_lock, like any lv_* call. */
extern const uint8_t zc_outfit_regular_start[] asm("_binary_Outfit_Regular_ttf_start");
extern const uint8_t zc_outfit_regular_end[]   asm("_binary_Outfit_Regular_ttf_end");
extern const uint8_t zc_outfit_light_start[]   asm("_binary_Outfit_Light_ttf_start");
extern const uint8_t zc_outfit_light_end[]     asm("_binary_Outfit_Light_ttf_end");

#define ZC_FONT_SLOTS 12
typedef struct { int px; lv_font_t *font; } zc_font_slot_t;

static const lv_font_t *zc_font_at(const char *weight, const uint8_t *data, size_t len, int px, zc_font_slot_t *slots)
{
    if (px < 4) px = 4;
    if (px > 400) px = 400;
    for (int i = 0; i < ZC_FONT_SLOTS; i++) {
        if (slots[i].font != NULL && slots[i].px == px) return slots[i].font;
    }
    for (int i = 0; i < ZC_FONT_SLOTS; i++) {
        if (slots[i].font != NULL) continue;
        slots[i].font = lv_tiny_ttf_create_data(data, len, px);
        if (slots[i].font == NULL) {
            ESP_LOGE(TAG, "Outfit %s at %d px: out of memory, using LVGL's default font", weight, px);
            return lv_font_get_default();
        }
        slots[i].px = px;
        return slots[i].font;
    }
    ESP_LOGE(TAG, "Outfit %s at %d px: all %d sizes in use, using LVGL's default font", weight, px, ZC_FONT_SLOTS);
    return lv_font_get_default();
}

extern "C" const lv_font_t *app_display_font(int px)
{
    static zc_font_slot_t slots[ZC_FONT_SLOTS];
    return zc_font_at("Regular", zc_outfit_regular_start, (size_t)(zc_outfit_regular_end - zc_outfit_regular_start), px, slots);
}

extern "C" const lv_font_t *app_display_font_light(int px)
{
    static zc_font_slot_t slots[ZC_FONT_SLOTS];
    return zc_font_at("Light", zc_outfit_light_start, (size_t)(zc_outfit_light_end - zc_outfit_light_start), px, slots);
}
#else
/* No fonts/ in the component this tree was generated from (a catalog older
 * than the TinyTTF change), so the CMakeLists embedded nothing: every size is
 * LVGL's default font, said once. */
static const lv_font_t *zc_font_fallback(int px)
{
    static bool said = false;
    if (!said) {
        said = true;
        ESP_LOGW(TAG, "no Outfit fonts in this build (asked for %d px): using LVGL's default font", px);
    }
    return lv_font_get_default();
}
extern "C" const lv_font_t *app_display_font(int px) { return zc_font_fallback(px); }
extern "C" const lv_font_t *app_display_font_light(int px) { return zc_font_fallback(px); }
#endif

/* Assigned by the panel driver block's display_node_init slot. */
static lv_display_t *s_disp = NULL;

/* Weak: product code defines app_display_on_touch() (app_display.h) to act on
 * any touch — wake a dimmed backlight, switch views. */
extern "C" __attribute__((weak)) void app_display_on_touch(void) {}

static void zc_display_touch_cb(lv_event_t *e)
{
    (void)e;
    app_display_on_touch();
}

${regions ? `/* The regions objects on the top layer share (app_display.h):
 * [edge, or the centre][alignment along it]. */
static lv_obj_t *s_regions[5][3] = {};

lv_obj_t *app_display_region(int position, int align)
{
    if (position < APP_DISPLAY_REGION_TOP || position > APP_DISPLAY_REGION_CENTER) {
        position = APP_DISPLAY_REGION_TOP;
    }
    if (align < APP_DISPLAY_ALIGN_START || align > APP_DISPLAY_ALIGN_END ||
        position == APP_DISPLAY_REGION_CENTER) {
        align = APP_DISPLAY_ALIGN_CENTER;
    }
    lv_obj_t **slot = &s_regions[position][align];
    if (*slot == NULL) {
        static const lv_align_t where[5][3] = {
            { LV_ALIGN_TOP_LEFT,    LV_ALIGN_TOP_MID,    LV_ALIGN_TOP_RIGHT },
            { LV_ALIGN_BOTTOM_LEFT, LV_ALIGN_BOTTOM_MID, LV_ALIGN_BOTTOM_RIGHT },
            { LV_ALIGN_TOP_LEFT,    LV_ALIGN_LEFT_MID,   LV_ALIGN_BOTTOM_LEFT },
            { LV_ALIGN_TOP_RIGHT,   LV_ALIGN_RIGHT_MID,  LV_ALIGN_BOTTOM_RIGHT },
            { LV_ALIGN_CENTER,      LV_ALIGN_CENTER,     LV_ALIGN_CENTER },
        };
        const bool column = position == APP_DISPLAY_REGION_LEFT || position == APP_DISPLAY_REGION_RIGHT;
        lv_obj_t *region = lv_obj_create(lv_layer_top());
        lv_obj_set_size(region, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
        lv_obj_set_style_bg_color(region, lv_color_black(), 0);
        lv_obj_set_style_bg_opa(region, LV_OPA_40, 0);
        lv_obj_set_style_border_width(region, 0, 0);
        lv_obj_set_style_radius(region, 4, 0);
        lv_obj_set_style_pad_all(region, 4, 0);
        lv_obj_set_style_pad_column(region, 8, 0);
        lv_obj_set_style_pad_row(region, 4, 0);
        lv_obj_set_flex_flow(region, column ? LV_FLEX_FLOW_COLUMN : LV_FLEX_FLOW_ROW);
        lv_obj_set_flex_align(region, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
        lv_obj_remove_flag(region, LV_OBJ_FLAG_SCROLLABLE);
        /* A region shows; a tap under it still reaches the card it covers. */
        lv_obj_remove_flag(region, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_align(region, where[position][align], 0, 0);
        *slot = region;
    }
    return *slot;
}
` : `/* Nothing in this product uses a region: nothing goes on the top layer. */
lv_obj_t *app_display_region(int position, int align)
{
    (void)position;
    (void)align;
    return NULL;
}
`}
/* Set once the cards exist: app_display_wait_ready() releases product code.
 * s_failed: the setup gave up (no LVGL port, no panel), so it never will. */
static volatile bool s_ready = false;
static volatile bool s_failed = false;

esp_err_t app_display_wait_ready(uint32_t timeout_ms)
{
    const TickType_t start = xTaskGetTickCount();
    while (!s_ready) {
        if (s_failed) {
            return ESP_ERR_NOT_SUPPORTED;
        }
        if (timeout_ms != UINT32_MAX &&
            (xTaskGetTickCount() - start) >= pdMS_TO_TICKS(timeout_ms)) {
            return ESP_ERR_TIMEOUT;
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    return ESP_OK;
}

bool app_display_lock(uint32_t timeout_ms)
{
    return lvgl_port_lock(timeout_ms);
}

void app_display_unlock(void)
{
    lvgl_port_unlock();
}

${collectSlot(rendered, 'display_statics')}

/* Hardware/param bus -> widgets. Runs OFF the LVGL task, so the whole
 * dispatch holds the LVGL mutex (0 = wait forever). Slot cases must NOT
 * lock again. */
static void display_driver_cb(
    app_driver_param_id_t param_id,
    app_driver_param_val_t val,
    app_driver_handle_t source,
    void *ctx)
{
    (void)source;
    (void)ctx;
    (void)val;
    if (!lvgl_port_lock(0)) return;
    switch (param_id) {
${collectSlot(rendered, 'display_driver_cb_cases', 4)}
    default:
        break;
    }
    lvgl_port_unlock();
}

${[...cardFns, ...layerFns].join('\n\n')}

/* Panel/touch bring-up + widget tree, in a task so it can NEVER block boot:
 * SPI panel init hangs forever on the emulator (and can stall on real
 * miswired hardware) — boot must still reach "ZeroCode AI firmware started"
 * or functional_testing times out on healthy firmware. Same degraded-state
 * philosophy as the camera driver. */
static void display_setup_task(void *arg)
{
    (void)arg;
    /* LVGL port init lives HERE too — under the emulator it never returns
     * (no SPI/LCD to drive), and it must not take app_main down with it. */
    const lvgl_port_cfg_t port_cfg = ESP_LVGL_PORT_INIT_CONFIG();
    if (lvgl_port_init(&port_cfg) != ESP_OK) {
        ESP_LOGE(TAG, "lvgl_port_init failed — display disabled");
        s_failed = true;
        vTaskDelete(NULL);
        return;
    }

    /* Panel (and optional touch) hardware — instance blocks, in product.yml
     * order. The panel's slot assigns s_disp. */
${collectSlot(rendered, 'display_node_init', 4)}

    if (s_disp == NULL) {
        ESP_LOGE(TAG, "no display panel block in this product — add drivers/display_ili9341_spi");
        s_failed = true;
        vTaskDelete(NULL);
        return;
    }

    /* Every touch, wherever it lands, reaches app_display_on_touch(): the
     * hook sits on the input device, which LVGL tells before any object, so a
     * full-screen object of the product's own cannot swallow it. */
    if (lvgl_port_lock(0)) {
        for (lv_indev_t *in = lv_indev_get_next(NULL); in != NULL; in = lv_indev_get_next(in)) {
            if (lv_indev_get_type(in) == LV_INDEV_TYPE_POINTER) {
                lv_indev_add_event_cb(in, zc_display_touch_cb, LV_EVENT_PRESSED, NULL);
            }
        }
        lvgl_port_unlock();
    }

${cardCalls.length ? `    /* One scrollable column of device cards, built under the LVGL lock. */
    if (lvgl_port_lock(0)) {
        lv_obj_t *col = lv_obj_create(lv_display_get_screen_active(s_disp));
        lv_obj_set_size(col, lv_pct(100), lv_pct(100));
        lv_obj_set_flex_flow(col, LV_FLEX_FLOW_COLUMN);
        lv_obj_set_style_pad_all(col, 8, 0);
        /* This container is full-bleed, so EVERY touch lands on it or a card —
         * never on the screen. Without bubbling, a screen-level input handler
         * (the obvious place to hook backlight wake, screensaver dismiss, an
         * activity timer) is registered successfully and then never fires.
         * That is silent and survives review: a panel that dims after a few
         * minutes then never wakes on a touch. Bubble input events up so the
         * screen really does see them. */
        lv_obj_add_flag(col, LV_OBJ_FLAG_EVENT_BUBBLE);
${cardCalls.join('\n')}
        lvgl_port_unlock();
    }
` : `    /* No device cards: the screen is the product's own. A full-screen column
     * here (opaque under LVGL's light theme) would cover a product that draws
     * its own UI. */
`}${layerCalls.length ? `    /* Over everything, on the top layer: built after the cards so they sit
     * above them. */
    if (lvgl_port_lock(0)) {
${layerCalls.join('\n')}
        lvgl_port_unlock();
    }
` : ''}
    /* Register only once widgets exist — driver_cb cases null-check anyway. */
    s_handle = app_driver_register_solution("display", display_driver_cb, NULL);
    s_ready = true;

    ESP_LOGI(TAG, "Display initialized");
    vTaskDelete(NULL);
}

esp_err_t app_display_init(void)
{
    xTaskCreate(display_setup_task, "display_setup", 6144, NULL, 4, NULL);
    ESP_LOGI(TAG, "Display setup started");
    return ESP_OK;
}
`
}

/** A board screen's size in pixels, from its device config: `x_max`/`y_max`
 *  where the board states them, else the panel timing an RGB or MIPI-DSI
 *  screen carries instead. Null when the definition names no size. */
export function boardPanelSize(cfg: Record<string, unknown>): { w: number; h: number } | null {
  const at = (o: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o)
  const pairs: Array<[unknown, unknown]> = [
    [cfg.x_max, cfg.y_max],
    [at(cfg, 'dpi_config', 'video_timing', 'h_size'), at(cfg, 'dpi_config', 'video_timing', 'v_size')],
    [at(cfg, 'rgb_panel_config', 'timings', 'h_res'), at(cfg, 'rgb_panel_config', 'timings', 'v_res')],
  ]
  for (const [w, h] of pairs) {
    if (Number(w) > 0 && Number(h) > 0) return { w: Number(w), h: Number(h) }
  }
  return null
}

export const displayGlue: FrameworkGlue = {
  id: 'display',
  files(ctx) {
    const { rendered, hasDeviceTypes, product, boardExtras, bmgrBoard, boardFacts } = ctx
    const out: GeneratedFile[] = []
    // The BOARD goes first. It is a panel contributor like any driver block
    // (see boardRendered), and the panel must bind before the touch that
    // registers against it — ordering here is the same rule product.yml
    // already has, applied to the one contributor that is not in product.yml.
    const displayRendered = [...boardExtras, ...rendered]
    if (!displayRendered.some(r => (r.slots['display_node_init'] ?? '').trim())) {
      // Loud at GENERATION, because the alternative is a display product whose
      // only symptom is a dark screen. A boardless product still reaches the
      // framework's own runtime check; a board product does not get to
      // discover on the bench that its pack was not readable.
      throw new Error(
        `product '${product.id}' uses the display framework but nothing provides a panel` +
        (bmgrBoard
          ? `. Board '${bmgrBoard}' declares no display_lcd device` +
            (boardFacts ? '' : ` and its pack could not be read (set ZC_BOARDS_DIR)`) +
            `, and the product instantiates no panel driver block.`
          : ` — add a panel driver block (e.g. drivers/display_ili9341_spi).`),
      )
    }
    if (product.ui === 'scene') {
      // ESP-GSP instead of LVGL: the product's scene under scenes/, the
      // board's panel presented through esp_display_present (display-scene.ts).
      assertSceneComposable(product, displayRendered, ctx.chip)
      // The panel's size and controller: from the board's own screen, else
      // from the panel driver block the product instantiates (its hres/vres
      // and the controller in its id, drivers/display_<chip>_<bus>). A touch
      // block is named display_touch_* and carries the slot too; it is not
      // the panel.
      const lcd = boardFacts?.devices.find(d => d.type === 'display_lcd')
      const panelBlock = lcd ? undefined : rendered.find(r => (r.slots['present_node_init'] ?? '').trim() && /^drivers\/display_(?!touch_)/.test(r.block.id))
      const blockCfg = (panelBlock?.cfg ?? {}) as Record<string, unknown>
      const blockChip = panelBlock ? /^drivers\/display_([a-z0-9]+)_/.exec(panelBlock.block.id)?.[1] : undefined
      let size: { w: number; h: number }
      if (lcd) {
        const fromBoard = boardPanelSize((lcd.config ?? {}) as Record<string, unknown>)
        if (!fromBoard) {
          throw new Error(`product '${product.id}': ui: scene cannot read the size of the board's screen '${lcd.name}' from its definition, so the scene would be drawn at the wrong size; use ui: cards on this board`)
        }
        size = fromBoard
      } else {
        size = { w: Number(blockCfg.hres) || 320, h: Number(blockCfg.vres) || 240 }
      }
      return sceneFiles(ctx, displayRendered, lcd?.chip ?? blockChip, size)
    }
    out.push({ path: 'components/app_display/app_display.cpp', content: genAppDisplayCpp(displayRendered) })
    if (hasDeviceTypes) {
      // Keep in step with the block's own CMakeLists (frameworks/display/
      // components/app_display), which a framework-only product compiles against.
      out.push({ path: 'components/app_display/CMakeLists.txt', content: `# The Outfit TTFs come from the display block's component tree. A catalog
# older than the TinyTTF change ships none, and this engine may run against
# one: then nothing is embedded, ZC_OUTFIT_EMBEDDED stays unset, and
# app_display_font() answers with LVGL's default font.
set(ZC_OUTFIT_FONTS "")
if(EXISTS "\${CMAKE_CURRENT_LIST_DIR}/fonts/Outfit-Regular.ttf" AND EXISTS "\${CMAKE_CURRENT_LIST_DIR}/fonts/Outfit-Light.ttf")
    set(ZC_OUTFIT_FONTS "fonts/Outfit-Regular.ttf" "fonts/Outfit-Light.ttf")
endif()
# The Material Symbols icon fonts, likewise from the block's tree: each style
# is its own source, so a style nothing calls is never linked (~47 KB each).
set(ZC_ICON_SRCS "")
set(ZC_ICON_FONTS "")
if(EXISTS "\${CMAKE_CURRENT_LIST_DIR}/fonts/MaterialSymbols-Outlined.ttf" AND EXISTS "\${CMAKE_CURRENT_LIST_DIR}/fonts/MaterialSymbols-Filled.ttf" AND EXISTS "\${CMAKE_CURRENT_LIST_DIR}/app_display_icons.cpp")
    set(ZC_ICON_SRCS "app_display_icons.cpp" "app_display_icons_filled.cpp")
    set(ZC_ICON_FONTS "fonts/MaterialSymbols-Outlined.ttf" "fonts/MaterialSymbols-Filled.ttf")
endif()
idf_component_register(
    SRCS "app_display.cpp" \${ZC_ICON_SRCS}
    INCLUDE_DIRS "include"
    PRIV_REQUIRES lvgl__lvgl espressif__esp_lvgl_port esp_lcd app_driver app_config
    EMBED_FILES \${ZC_OUTFIT_FONTS} \${ZC_ICON_FONTS}
)
if(ZC_OUTFIT_FONTS)
    target_compile_definitions(\${COMPONENT_LIB} PRIVATE ZC_OUTFIT_EMBEDDED=1)
endif()
` })
    }
    return out
  },
}
