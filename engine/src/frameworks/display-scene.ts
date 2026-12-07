// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

import type { Product, RenderedInstance } from '../types.js'
import { collectSlot } from '../generator-common.js'
import type { FrameworkContext, GeneratedFile } from './glue.js'

/**
 * app_display.cpp for `ui: scene` — the display framework on ESP-GSP.
 *
 * The screen is a JSON scene under `scenes/` (the writer's), compiled by gspc
 * at build time into a bundle this component embeds (`gsp_add_bundle`). This
 * file only brings the panel up and starts the GSP runtime on it; the product
 * drives the scene through the generated `gsp_<scene>_<name>_*` setters and
 * `app_display_ui()`.
 *
 * The panel comes from a `present_node_init` slot (the board contributor's,
 * or a panel driver block's) that fills `s_target`, the
 * esp_display_present target config GSP presents through. There is no LVGL
 * here: no port, no lock, no cards. The same `app_display_on_touch()` hook
 * exists, driven from the touch controller's wake interrupt and delivered on
 * the UI loop by a GSP timer — so only a controller whose interrupt line is
 * wired calls it.
 */

/** The esp-gsp component this engine composes for scene mode. One pin, the
 *  same one the agent image carries a gspc for. */
export const ESP_GSP_VERSION = '==1.11.0'

/** Panels whose refresh window must start and end on a 4-pixel grid. The
 *  CO5300 (ESP-Mosaico) QSPI controller: the BSP and GSP's own adapter both
 *  set it, and a 2-pixel grid is what slanted LVGL text on it. */
const ALIGN4_PANELS = new Set(['co5300', 'sh8601'])

export function sceneAlignment(panelChip: string | undefined): number {
  return ALIGN4_PANELS.has((panelChip ?? '').toLowerCase()) ? 4 : 0
}

export function genAppDisplaySceneCpp(rendered: RenderedInstance[], alignment: number): string {
  return `#include "app_display.h"
#include "app_driver.h"
#include "app_config.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include "esp_gsp_esp_lcd.h"
#include "bundle_gsp.h"
${collectSlot(rendered, 'present_includes')}

static const char *TAG = "app_display";

/* The panel GSP presents through, filled by the present_node_init slot. */
static esp_display_present_target_config_t s_target;
static bool s_have_panel = false;
static esp_lcd_touch_handle_t s_touch = NULL;
static esp_gsp_handle_t s_ui = NULL;
static volatile bool s_touch_pending = false;

/* Weak: product code defines app_display_on_touch() (app_display.h). */
extern "C" __attribute__((weak)) void app_display_on_touch(void) {}

${collectSlot(rendered, 'present_statics')}

/* From the touch controller's interrupt: no I2C, no GSP here — a flag the UI
 * loop's timer below turns into app_display_on_touch(). */
static void zc_touch_wake_isr(void *ctx)
{
    (void)ctx;
    s_touch_pending = true;
}

static void zc_touch_tick(esp_gsp_handle_t ui, void *ctx)
{
    (void)ui;
    (void)ctx;
    if (s_touch_pending) {
        s_touch_pending = false;
        app_display_on_touch();
    }
}

/* Panel bring-up + GSP start, in a task so it can NEVER block boot (the same
 * rule as the LVGL path: a panel that hangs must not take app_main with it). */
static void display_setup_task(void *arg)
{
    (void)arg;
    memset(&s_target, 0, sizeof(s_target));
${collectSlot(rendered, 'present_node_init', 4)}

    if (!s_have_panel) {
        ESP_LOGE(TAG, "no display panel came up — the scene has nothing to draw on");
        vTaskDelete(NULL);
        return;
    }

    esp_gsp_config_t app_config = gsp_bundle_config();
    esp_gsp_esp_lcd_config_t lcd = ESP_GSP_ESP_LCD_CONFIG_INIT();
    lcd.display = s_target;
    lcd.touch = s_touch;${alignment ? `
    /* This panel refreshes on a ${alignment}-pixel grid: GSP expands every
     * producer raster to it (the BSP's rounder covers only LVGL). */
    lcd.render_alignment.x_pixels = ${alignment};
    lcd.render_alignment.width_pixels = ${alignment};` : ''}
    if (s_touch) {
        lcd.touch_wake_from_isr = zc_touch_wake_isr;
    }
    esp_err_t err = esp_gsp_esp_lcd_start(&app_config, &lcd, &s_ui);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_gsp_esp_lcd_start failed: %s", esp_err_to_name(err));
        s_ui = NULL;
        vTaskDelete(NULL);
        return;
    }
    /* A bundle of several scenes starts on its FIRST scene in file order
     * (agenda before main); the product starts on main. Safe from any task. */
    if (GSP_BUNDLE_SCENE_MAIN != 0) {
        (void)esp_gsp_goto_scene(s_ui, GSP_BUNDLE_SCENE_MAIN, ESP_GSP_NO_TRANSITION);
    }
    if (s_touch) {
        /* Best-effort: without the timer the scene still draws and its own
         * buttons still work; only app_display_on_touch() goes quiet. */
        (void)esp_gsp_timer_create(s_ui, 40, zc_touch_tick, NULL);
    }
    ESP_LOGI(TAG, "Display initialized (GSP scene)");
    vTaskDelete(NULL);
}

extern "C" esp_gsp_handle_t app_display_ui(void)
{
    return s_ui;
}

esp_err_t app_display_init(void)
{
    /* GSP validates the bundle on the task that starts it: give it room. */
    xTaskCreate(display_setup_task, "display_setup", 20480, NULL, 4, NULL);
    ESP_LOGI(TAG, "Display setup started (GSP scene)");
    return ESP_OK;
}
`
}

export const APP_DISPLAY_SCENE_HEADER = `/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ESP ZeroCode AI - Display framework, scene mode (ESP-GSP).
 *
 * The screen is the JSON scene(s) under scenes/ (fonts under
 * components/app_display/fonts/), compiled at build time; this component
 * starts the GSP runtime on the board's panel. How a scene is written is in
 * scenes/README.md. Product code drives it from C/C++:
 *
 *   #include "bundle_gsp.h"   // the generated names: GSP_<SCENE>_BIND_<NAME>_T,
 *                             // GSP_<SCENE>_OBJ_KEY_<NAME>, GSP_<SCENE>_PROP_KEY_Y …
 *   esp_gsp_set_text(ui, GSP_MAIN_BIND_TITLE_T, "12:34");
 *   esp_gsp_set_visible(ui, bind, true);           esp_gsp_set_color(ui, bind, rgb565);
 *   esp_gsp_component_set_value(ui, key, v);       // an arc or a chart
 *   esp_gsp_component_set_property(ui, key, GSP_MAIN_PROP_KEY_Y, &y);
 *   esp_gsp_component_animate_property_to(ui, key, prop, &y, 600, ESP_GSP_EASE_OUT);
 *   esp_gsp_animate_color(ui, bind, rgb565, ms);   // a fade
 *   esp_gsp_timer_create(ui, period_ms, cb, ctx);  // cb runs on the UI loop
 *   esp_gsp_on_event(ui, cb, ctx);                 // a scene "callback" (a tap on a button)
 *
 * Make GSP calls on the UI loop: from a timer created with
 * esp_gsp_timer_create, or from an event callback. Other tasks (Wi-Fi, a
 * sensor, the console) write to a mutex-guarded mailbox the timer reads; that
 * keeps one frame's changes together and is the pattern to follow here. The
 * handle below is NULL until the display task has started the runtime, a few
 * hundred ms after boot: poll it from a FreeRTOS timer or task before the
 * first call, never at app_main.
 */

#pragma once

#include <esp_err.h>
#include "esp_gsp.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t app_display_init(void);

/** The running GSP UI, or NULL until the display task has started it (it
 *  comes up a few hundred ms after boot): poll until non-NULL before the
 *  first setter, or register from a GSP timer. */
esp_gsp_handle_t app_display_ui(void);

/**
 * Called on a touch of the screen, wherever it lands, on the UI loop. It is
 * driven by the touch controller's interrupt line: a controller with none
 * wired (no interrupt pin in the board's definition, or a touch block left
 * at int_gpio: -1) never calls it. A full-screen button with a callback in
 * the scene catches a tap on any touch screen. Define it in product code to
 * wake a dimmed screen or switch pages. Never blocks.
 */
void app_display_on_touch(void);

#ifdef __cplusplus
}
#endif
`

export const APP_DISPLAY_SCENE_CMAKE = `idf_component_register(
    SRCS "app_display.cpp"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES espressif__esp-gsp esp_lcd app_driver app_config
)
# The product's scenes (firmware/scenes/*.json) compiled into this component's
# bundle; the generated bundle_gsp.h and per-scene headers, and esp-gsp's own
# headers, are exposed to every component that requires app_display, so
# product code drives the scene. esp-gsp is a PRIVATE requirement on purpose:
# it attaches its runtime objects to every target that links it, and
# app_logic is linked whole-archive — a second copy there is a duplicate
# definition at link. Product code needs only the headers.
gsp_add_bundle(\${COMPONENT_LIB})
target_include_directories(\${COMPONENT_LIB} PUBLIC "\${CMAKE_CURRENT_BINARY_DIR}/gsp_gen_bundle")
idf_component_get_property(zc_gsp_dir espressif__esp-gsp COMPONENT_DIR)
target_include_directories(\${COMPONENT_LIB} PUBLIC "\${zc_gsp_dir}/include")
`

/** The seed scene: the panel's size, a dark ground, the palette and type
 *  scale as named styles, one label. The writer replaces it. */
export function seedScene(width: number, height: number): string {
  const scene = {
    screen: 'main',
    w: width,
    h: height,
    screen_bg: '#000000',
    font: '../components/app_display/fonts/Outfit-Regular.ttf',
    default_font_size: 16,
    swipe: false,
    objects: [
      {
        type: 'label', parent: -1, name: 'title',
        x: 0, y: Math.round(height / 2) - 30, w: width, h: 60,
        text: 'ZeroCode AI', font: '../components/app_display/fonts/Outfit-Light.ttf', font_size: 40,
        fg_color: '#F4F1EA', text_align: 'center', bind: 'title_t',
      },
    ],
  }
  return JSON.stringify(scene, null, 1) + '\n'
}

/** Scene mode's refusals, at generation: loud, named, never a dark screen. */
export function assertSceneComposable(product: Product, rendered: RenderedInstance[], chip: string): void {
  if (chip === 'esp32h2') {
    throw new Error(`product '${product.id}': ui: scene is not available on esp32h2 (esp-gsp has no esp32h2 target); use ui: cards`)
  }
  const cards = rendered.filter(r => (r.slots['display_widget_create'] ?? '').trim()).map(r => r.block.id)
  if (cards.length) {
    throw new Error(
      `product '${product.id}': ui: scene cannot compose device types that render LVGL cards (${[...new Set(cards)].join(', ')}); ` +
      'either keep the device types and use ui: cards, or drive those devices from product code and the scene',
    )
  }
  const panels = rendered.filter(r => (r.slots['display_node_init'] ?? '').trim() && !(r.slots['present_node_init'] ?? '').trim() && !r.block.id.startsWith('_board/')).map(r => r.block.id)
  if (panels.length) {
    throw new Error(
      `product '${product.id}': ui: scene has no binding yet for the panel block(s) ${[...new Set(panels)].join(', ')}; ` +
      'use a panel block that has one, a board whose definition declares its screen, or ui: cards',
    )
  }
}

/** How a scene is written, beside the seed scene. Framework knowledge lives
 *  in the tree the writer is handed, not in an agent prompt — the same place
 *  the LVGL path keeps its explanations (app_display.cpp's comments). */
/** What the panel hides from a square scene: the ESP-Mosaico's CO5300 is a
 *  rounded square (about R60), a watch-module CO5300 and the Dial's GC9A01
 *  are circles. Empty for a plain rectangle. */
export function panelMaskNote(panelChip: string | undefined, width: number): string {
  const chip = (panelChip ?? '').toLowerCase()
  if (chip === 'co5300') {
    return width >= 480
      ? " This CO5300 panel is the ESP-Mosaico's 480x480 square with corners of about 60 px radius: within that radius of a corner nothing shows, and a 60 px inset on every edge wastes the sides."
      : ' This CO5300 panel is a circle: the corners of the square scene are not visible.'
  }
  if (chip === 'gc9a01') return ` This GC9A01 panel is a ${width} px circle: the corners of the square scene are not visible.`
  return ''
}

export function sceneReadme(width: number, height: number, panelChip?: string): string {
  return `# The screen: a GSP scene

This product's screen is its own design, drawn by ESP-GSP from the JSON
scene(s) in this directory (\`ui: scene\` in artifacts/template.yaml). gspc
compiles them into the firmware at build time; \`preview_scene\` compiles and
renders a scene on the host and hands back a picture, so look at every change
here before \`run_build\`. There is no LVGL in this product: never include
lvgl.h, never compose a device type that renders a card.

## One file per screen

The firmware starts on \`main\`. Every other file is a scene the C code switches to with \`esp_gsp_goto_scene(app_display_ui(), GSP_BUNDLE_SCENE_<NAME>, ESP_GSP_CROSS_FADE)\` (the ids are in \`bundle_gsp.h\`, generated at build time), or the person swipes to when \`swipe\` is on.

\`\`\`json
{ "screen": "main", "w": ${width}, "h": ${height}, "screen_bg": "#0B0D14",
  "font": "../components/app_display/fonts/Outfit-Regular.ttf", "default_font_size": 16,
  "objects": [ ... ] }
\`\`\`

Several pages are several full-screen \`container\` objects in one scene, each
with \`"hidden": true/false\` and \`"bind": "<name>_v", "bind_target": "visible"\`,
so C shows one and hides the rest. Later objects paint above earlier ones.
\`"parent": -1\` is the screen; \`"parent_name"\` nests an object in a container.

Object types: \`label\` (text, font, font_size, fg_color, text_align,
\`"overflow": "ellipsis"\`), \`container\` (bg_color, radius, border_color,
border_width, clip_children), \`shape\` (circle / rect), \`arc\` (min, max, value,
start_angle, sweep, thickness, fg_color, bg_color), \`chart\`, \`button\`
(\`"callback": "<name>"\`). A full-screen \`button\` with a callback is how a tap
anywhere reaches product code on every touch screen; app_display_on_touch()
also fires when the touch controller's interrupt line is wired.

## What a scene can and cannot be

Every object is one of ESP-GSP's own types (\`gspc schema\` lists them all:
label, container, shape, image incl. PNG and SVG, arc, progress, chart,
needle, clock, slider, toggle, button, list, table, grid, tabview,
carousel, keyboard, ...; \`gspc cards --brief <type>\` gives a type's fields).
A new object type cannot be written: a custom look is a composition of these,
and the one way to draw pixels from C is an \`image\` with \`"canvas": "draw"\`.
If the spec needs something none of this can draw well (many moving sprites,
a hand-drawn gauge, a map, a per-pixel effect), say so and move the product
to the LVGL path: remove the \`ui: scene\` line from artifacts/template.yaml
and re-apply, and product code then draws with LVGL's canvas and widgets.

## Text and fonts

\`"font"\` names a TTF under ../components/app_display/fonts/ (Outfit-ExtraLight,
-Light, -Regular, -Medium, -SemiBold) and \`"font_size"\` is pixels at ANY size:
130-pixel clock digits are a font, never a scaled label. A label whose text
changes at run time gets \`"bind": "<name>_t"\` and a \`"font_charset"\` of exactly
the characters it will show (\`"0123456789:"\` for a clock), so the compiled font
stays small.

## Colour and layout

Colours are \`#RRGGBB\`. Decide a palette once (ink, muted, faint, one accent,
an up and a down colour) and use only it; a dark ground with light type reads
best on an AMOLED. Keep text and touch targets clear of a round or
rounded-corner panel's corners.${panelMaskNote(panelChip, width)} A value that moves at run time — a sprite's
x or y, an opacity — is declared with a range: \`"x": {"default": 100, "min": -40, "max": ${width + 40}}\`.

## Driving it from C

The generated names are in \`bundle_gsp.h\` (\`GSP_<SCENE>_BIND_<NAME>_T\`,
\`GSP_<SCENE>_OBJ_KEY_<NAME>\`, \`GSP_<SCENE>_PROP_KEY_<PROP>\`); the calls and the
one pattern — make GSP calls on the UI loop, from an esp_gsp timer or an event
callback — are in components/app_display/include/app_display.h.

Recipes: a rolling digit is two labels in a clipped container, the new one
animated in from below while the old one leaves upward
(\`esp_gsp_component_animate_property_to\` on Y, ~600 ms, ease out), then swap
which is in front. A seconds ring is a circle sprite placed on a radius each
tick, or an \`arc\` whose value is set each second. A page change animates a
full-screen black rect's opacity up, switches visibility, and animates it down.
`
}

export function sceneFiles(ctx: FrameworkContext, displayRendered: RenderedInstance[], panelChip: string | undefined, size: { w: number; h: number }): GeneratedFile[] {
  return [
    { path: 'components/app_display/app_display.cpp', content: genAppDisplaySceneCpp(displayRendered, sceneAlignment(panelChip)) },
    { path: 'components/app_display/include/app_display.h', content: APP_DISPLAY_SCENE_HEADER },
    { path: 'components/app_display/CMakeLists.txt', content: APP_DISPLAY_SCENE_CMAKE },
    // The sample's own screens when it carries them, else the seed; the seed
    // main.json stays unless the sample names one, since the firmware starts
    // on `main`.
    ...(ctx.productScenes ?? []).map(sc => ({ path: `scenes/${sc.name}`, content: sc.content })),
    ...((ctx.productScenes ?? []).some(sc => sc.name === 'main.json') ? [] : [{ path: 'scenes/main.json', content: seedScene(size.w, size.h) }]),
    { path: 'scenes/README.md', content: sceneReadme(size.w, size.h, panelChip) },
  ]
}
