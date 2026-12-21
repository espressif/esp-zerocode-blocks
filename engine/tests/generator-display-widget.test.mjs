#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * behaviors/display_widget: one small widget per instance — a param's dot,
 * flag, value, bar or icon, or text_fn's string as text or a QR code — placed
 * anchored in a top-layer region, as a card, or full screen.
 *
 * Guards: only a card brings the card column, so a product with anchored widgets alone
 * keeps its screen; each anchored widget asks the framework for the region at
 * its own position and alignment; and the build refuses a widget whose kind
 * and source, value type or QR size do not go together.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const { generate, validateProduct } = eng
const CXX = process.env.CXX || 'c++'
const haveCxx = spawnSync(CXX, ['--version']).status === 0

// The real block: its block.yml and its slots.
const BLOCK_DIR = join(ROOT, 'code_blocks/behaviors/display_widget')
const SLOT_DIR = join(BLOCK_DIR, 'slots')
const slots = Object.fromEntries(readdirSync(SLOT_DIR).map((f) => [basename(f, extname(f)), readFileSync(join(SLOT_DIR, f), 'utf-8')]))
const WIDGET = { ...parse(readFileSync(join(BLOCK_DIR, 'block.yml'), 'utf-8')), id: 'behaviors/display_widget', kind: 'behavior', slots }
const PANEL = { id: 'drivers/fx_panel', kind: 'driver', description: 'panel', slots: { display_node_init: '{ s_disp = NULL; }' } }
const CARD = { id: 'device_types/fx_card', kind: 'device_type', description: 'card', slots: { display_widget_create: '{ lv_obj_t *c = lv_obj_create(parent); (void)c; }' } }
const DISPLAY = { id: 'frameworks/display', kind: 'framework', description: 'display', slots: { main_init: 'ESP_ERROR_CHECK(app_display_init());' } }

const product = (instances) => ({ id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: ['display'], instances })
const PANEL_INST = { block: 'drivers/fx_panel', prefix: 'P', cfg: {} }
const widget = (prefix, cfg) => ({ block: 'behaviors/display_widget', prefix, cfg })

/** Generate a product from these blocks; returns app_display.cpp. */
async function displayCpp(t, instances) {
  const root = mkdtempSync(join(tmpdir(), 'zc-gen-widget-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nvoid app_main(void) {\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  for (const b of [WIDGET, PANEL, CARD, DISPLAY]) {
    mkdirSync(join(templates, 'code_blocks', b.id), { recursive: true })
    writeFileSync(join(templates, 'code_blocks', b.id, 'block.yml'), JSON.stringify(b, null, 2))
  }
  const outDir = join(root, 'out')
  await generate({ templatesDir: templates, baseFirmwareDir: base }, { product: product(instances), board: null, chip: 'esp32s3', outDir })
  return readFileSync(join(outDir, 'components/app_display/app_display.cpp'), 'utf-8')
}

test('a quote in a widget\'s text, or a text_fn that is not a C name, is refused before it reaches C', () => {
  const blocks = new Map([WIDGET, PANEL, DISPLAY].map((b) => [b.id, b]))
  const errs = (cfg) => validateProduct(product([PANEL_INST, widget('W', cfg)]), blocks).errors
    .map((e) => e.message).filter((m) => /does not match/.test(m))
  assert.deepEqual(errs({ param: 'APP_DRIVER_PARAM_X', text: 'REC' }), [])
  assert.match(errs({ param: 'APP_DRIVER_PARAM_X', text: 'RE"C' })[0], /cfg\.text='RE"C' does not match/)
  assert.match(errs({ kind: 'qr', text_fn: 'f(); abort' })[0], /cfg\.text_fn='f\(\); abort' does not match/)
  // A line break inside a C string literal does not compile: refused here, not by the compiler.
  assert.match(errs({ param: 'APP_DRIVER_PARAM_X', text: 'TWO\nLINES' })[0], /cfg\.text='TWO\nLINES' does not match/)
  assert.match(errs({ kind: 'value', value_type: 'u8', param: 'APP_DRIVER_PARAM_X', unit: 'C\r' })[0], /cfg\.unit='C\r' does not match/)
})

test('a param of another type than value_type fails validation', () => {
  const blocks = new Map([WIDGET, PANEL, DISPLAY, {
    id: 'drivers/fx_level', kind: 'driver', description: 'level', param_refs: { level_param: 'u8' }, params: { level_param: { type: 'string', required: true } },
  }].map((b) => [b.id, b]))
  const msgs = (value_type) => validateProduct(product([PANEL_INST,
    { block: 'drivers/fx_level', prefix: 'L', cfg: { level_param: 'APP_DRIVER_PARAM_LEVEL' } },
    widget('W', { kind: 'value', param: 'APP_DRIVER_PARAM_LEVEL', value_type })]), blocks).errors.map((e) => e.message)
  assert.deepEqual(msgs('u8').filter((m) => /conflicting types/.test(m)), [])
  assert.match(msgs('i16').find((m) => /conflicting types/.test(m)) ?? '', /APP_DRIVER_PARAM_LEVEL' conflicting types: u8 vs i16/)
})

test('anchored widgets ask for their own region; only a card brings the card column', async (t) => {
  const cpp = await displayCpp(t, [
    PANEL_INST,
    widget('W_NET', { kind: 'icon', icon: 'WIFI', param: 'APP_DRIVER_PARAM_ONLINE', position: 'top', align: 'start' }),
    widget('W_BAT', { kind: 'value', value_type: 'u8', param: 'APP_DRIVER_PARAM_BATTERY', unit: '%', position: 'top', align: 'end' }),
    widget('W_QR', { kind: 'qr', text_fn: 'app_rainmaker_prov_payload', text: 'Scan in the RainMaker app', place: 'overlay' }),
  ])
  assert.match(cpp, /lv_obj_t \*app_display_region\(int position, int align\)/)
  assert.equal((cpp.match(/static lv_obj_t \*s_regions\[5\]\[3\]/g) ?? []).length, 1)
  const asks = [...cpp.matchAll(/app_display_region\(ZC_W_POS_(\w+), ZC_W_ALIGN_(\w+)\)/g)].map((m) => `${m[1]}/${m[2]}`)
  // W_QR renders the same slot, but as an overlay its region branch is compiled out.
  assert.deepEqual(asks, ['top/start', 'top/end', 'top/center'])
  assert.match(cpp, /#define ZC_W_QR_PLACE ZC_W_PLACE_overlay/)
  // Three top-layer widgets, built under the lock, and no card column.
  assert.deepEqual([...cpp.matchAll(/^\s+zc_(\w+)_display_layer_init\(\);$/gm)].map((m) => m[1]), ['w_net', 'w_bat', 'w_qr'])
  assert.doesNotMatch(cpp, /_display_card_init\(/)
  assert.doesNotMatch(cpp, /lv_obj_t \*col = /)
  // The text_fn is declared with C linkage, and every choice is fixed at generation.
  assert.match(cpp, /extern "C" bool app_rainmaker_prov_payload\(char \*out, size_t len\);/)
  assert.match(cpp, /lv_label_set_text\(s_w_net_mark, LV_SYMBOL_WIFI\)/)
})

test('a card widget sits in the card column beside the device cards', async (t) => {
  const cpp = await displayCpp(t, [
    PANEL_INST,
    { block: 'device_types/fx_card', prefix: 'LIGHT', cfg: {} },
    widget('W_MODE', { kind: 'flag', param: 'APP_DRIVER_PARAM_AUTO', text: 'AUTO', place: 'card' }),
  ])
  assert.deepEqual([...cpp.matchAll(/^\s+zc_(\w+)_display_card_init\(col\);$/gm)].map((m) => m[1]), ['light', 'w_mode'])
  assert.doesNotMatch(cpp, /_display_layer_init\(/)
  // No widget asks for a region: the framework's helper is the stub.
  assert.doesNotMatch(cpp, /s_regions/)
  assert.match(cpp, /Nothing in this product uses a region/)
})

/* ── the build's refusals ──────────────────────────────────────────────── */

const DEFAULTS = Object.fromEntries(Object.entries(WIDGET.params).map(([k, p]) => [k, p.default ?? '']))
// The shared constants, without the inline helpers that need LVGL.
const DEFS = (() => {
  const inc = slots.display_includes.split('\n').filter((l) => !l.startsWith('#include')).join('\n')
  return `${inc.slice(0, inc.indexOf('/* A param as a number'))}\n#endif\n`
})()

/** The rules at the top of display_statics, compiled with this cfg: '' when it
 *  compiles, else the compiler's message. */
function rules(cfg) {
  const statics = eng.__substituteForTest(slots.display_statics, { prefix: 'W', prefix_lc: 'w', cfg: { ...DEFAULTS, ...cfg } })
  const src = `#include <stddef.h>
#define APP_DISPLAY_REGION_TOP 0
#define APP_DISPLAY_REGION_BOTTOM 1
#define APP_DISPLAY_REGION_LEFT 2
#define APP_DISPLAY_REGION_RIGHT 3
#define APP_DISPLAY_REGION_CENTER 4
#define APP_DISPLAY_ALIGN_START 0
#define APP_DISPLAY_ALIGN_CENTER 1
#define APP_DISPLAY_ALIGN_END 2
${DEFS}
${statics.slice(0, statics.indexOf('static lv_obj_t *s_w_root'))}
`
  const dir = mkdtempSync(join(tmpdir(), 'zc-widget-rules-'))
  try {
    writeFileSync(join(dir, 'a.cpp'), src)
    const r = spawnSync(CXX, ['-std=c++17', '-fsyntax-only', join(dir, 'a.cpp')], { encoding: 'utf8' })
    return r.status === 0 ? '' : r.stderr
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('kind, source and value type that go together compile', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  assert.equal(rules({ kind: 'icon', param: 'APP_DRIVER_PARAM_X' }), '')
  assert.equal(rules({ kind: 'flag', param: 'APP_DRIVER_PARAM_X', text: 'HEAT' }), '')
  assert.equal(rules({ kind: 'value', param: 'APP_DRIVER_PARAM_X', value_type: 'i16', scale: 10, decimals: 1 }), '')
  assert.equal(rules({ kind: 'bar', param: 'APP_DRIVER_PARAM_X', value_type: 'u8' }), '')
  assert.equal(rules({ kind: 'text', text_fn: 'ip_text' }), '')
  assert.equal(rules({ kind: 'qr', text_fn: 'prov', size: 0 }), '')
  assert.equal(rules({ kind: 'qr', text_fn: 'prov', size: 96 }), '')
})

test('the build refuses a widget whose parts do not go together, and says why', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  assert.match(rules({ kind: 'qr' }), /kind qr shows the string text_fn gives — set text_fn/)
  assert.match(rules({ kind: 'text', text_fn: 'f', param: 'APP_DRIVER_PARAM_X' }), /kind text takes text_fn, not param/)
  assert.match(rules({ kind: 'icon' }), /kind icon shows a param — set param/)
  assert.match(rules({ kind: 'dot', param: 'APP_DRIVER_PARAM_X', text_fn: 'f' }), /kind dot takes param, not text_fn/)
  assert.match(rules({ kind: 'dot', param: 'APP_DRIVER_PARAM_X', value_type: 'u8' }), /kind dot shows a bool — value_type must be bool/)
  assert.match(rules({ kind: 'value', param: 'APP_DRIVER_PARAM_X' }), /kind value shows a number — set value_type/)
  assert.match(rules({ kind: 'qr', text_fn: 'f', size: 64 }), /size must be 0 \(fit the screen\) or at least 96 px/)
  assert.match(rules({ kind: 'value', param: 'APP_DRIVER_PARAM_X', value_type: 'u8', scale: 0 }), /scale must be at least 1/)
  assert.match(rules({ kind: 'bar', param: 'APP_DRIVER_PARAM_X', value_type: 'u8', min: 10, max: 10 }), /min must be less than max/)
  assert.match(rules({ kind: 'flag', param: 'APP_DRIVER_PARAM_X' }), /a flag is its text — set text/)
})
