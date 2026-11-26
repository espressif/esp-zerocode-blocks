#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `frame_routes:` — a frame source instance's frames into a
 * frame sink instance, both named by prefix (app_frame.h has the contract).
 *
 * What each test is really guarding:
 *
 *   - a route that names nothing, or names the wrong side, is refused at
 *     VALIDATION with the sources and sinks the product does have — the
 *     failure it replaces is a screen that stays black on the bench;
 *   - the generator writes the pump only for a product that routes, so every
 *     other product's app_main.cpp is byte-identical to before;
 *   - the pump asks the source for what the SINK wants (a format both sides
 *     support, the sink's rendered size and rate), which is what lets a
 *     converting source do the work;
 *   - a sink with no other input (needs_route) composed without a route is
 *     refused — it would build, boot and never see a frame.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate, validateProduct } = await import(join(ROOT, 'engine/dist/index.js'))

/* ── fixtures ────────────────────────────────────────────────────────── */

const SOURCE = {
  id: 'drivers/fx_source', kind: 'driver', description: 'a frame source',
  frame_source: { symbol: 'fx_frames', header: 'fx_source.h', component: 'app_fx', formats: ['rgb565', 'rgb888', 'h264'] },
}
const SINK = {
  id: 'drivers/fx_sink', kind: 'driver', description: 'a frame sink',
  params: { width: { type: 'int', default: 64 }, height: { type: 'int', default: 48 } },
  frame_sink: {
    show: '{{prefix_lc}}_show', header: 'app_config.h', component: 'app_display',
    formats: ['gray8', 'rgb565'], width: '{{cfg.width}}', height: '{{cfg.height}}',
  },
}
const GREY_SINK = { ...SINK, id: 'drivers/fx_grey_sink', frame_sink: { ...SINK.frame_sink, formats: ['gray8'] } }
const WRITER = {
  id: 'drivers/fx_writer', kind: 'driver', description: 'takes anything, only from a route',
  frame_sink: { show: '{{prefix_lc}}_show', active: '{{prefix_lc}}_active', header: 'app_config.h', component: 'app_logic', needs_route: true },
}
const PLAIN = { id: 'drivers/fx_plain', kind: 'driver', description: 'neither' }

const BLOCKS = new Map([SOURCE, SINK, GREY_SINK, WRITER, PLAIN].map((b) => [b.id, b]))

const product = (instances, frame_routes) => ({
  id: 'fx-product', name: 'fx', description: 'fx', keywords: [], frameworks: [], instances,
  ...(frame_routes === undefined ? {} : { frame_routes }),
})
const inst = (block, prefix, cfg = {}) => ({ block, prefix, cfg })
const both = [inst('drivers/fx_source', 'CAM'), inst('drivers/fx_sink', 'VIEW')]

const errs = (p, blocks = BLOCKS) => validateProduct(p, blocks).errors.map((e) => e.message).filter((m) => /frame_routes|frame_source|frame_sink/.test(m))
const warns = (p) => validateProduct(p, BLOCKS).warnings.map((e) => e.message).filter((m) => /frame_routes/.test(m))

/* ── validation ──────────────────────────────────────────────────────── */

test('a route from a source to a sink is valid', () => {
  assert.deepEqual(errs(product(both, [{ from: 'CAM', to: 'VIEW', fps: 10 }])), [])
  assert.deepEqual(warns(product(both, [{ from: 'CAM', to: 'VIEW' }])), [])
})

test('a route to a prefix nobody has names the sinks the product does have', () => {
  const m = errs(product(both, [{ from: 'CAM', to: 'SCREEN' }]))
  assert.equal(m.length, 1)
  assert.match(m[0], /no instance has the prefix 'SCREEN'.*frame sinks in this product: VIEW \(drivers\/fx_sink\)/)
})

test('a route from an instance that is not a frame source is refused', () => {
  const p = product([...both, inst('drivers/fx_plain', 'PLAIN')], [{ from: 'PLAIN', to: 'VIEW' }])
  assert.match(errs(p)[0], /'PLAIN' is drivers\/fx_plain, which is not a frame source.*CAM \(drivers\/fx_source\)/)
})

test('frame_routes must be a list of from/to maps', () => {
  assert.match(errs(product(both, { from: 'CAM', to: 'VIEW' }))[0], /frame_routes must be a list/)
  assert.match(errs(product(both, [{ from: 'CAM' }]))[0], /needs from: and to:/)
  assert.match(errs(product(both, [{ from: 'CAM', to: 'VIEW', rate: 5 }]))[0], /unknown key\(s\) rate/)
  assert.match(errs(product(both, [{ from: 'CAM', to: 'VIEW', fps: 0 }]))[0], /fps must be a whole number/)
})

test('one sink fed by two routes is refused', () => {
  const p = product([...both, inst('drivers/fx_source', 'CAM2')],
    [{ from: 'CAM', to: 'VIEW' }, { from: 'CAM2', to: 'VIEW' }])
  assert.match(errs(p).at(-1), /VIEW is fed by 2 routes \(from CAM, CAM2\)/)
})

test('a sink and a source with no format in common are refused', () => {
  const p = product([inst('drivers/fx_source', 'CAM'), inst('drivers/fx_grey_sink', 'G')], [{ from: 'CAM', to: 'G' }])
  assert.match(errs(p)[0], /CAM delivers rgb565\/rgb888\/h264 and G takes gray8 — nothing in common/)
})

test('a route may name its format, which both sides must support', () => {
  const ok = product([inst('drivers/fx_source', 'CAM'), inst('drivers/fx_writer', 'REC')], [{ from: 'CAM', to: 'REC', format: 'h264' }])
  assert.deepEqual(errs(ok), [])
  const bad = product(both, [{ from: 'CAM', to: 'VIEW', format: 'h264' }])
  assert.match(errs(bad)[0], /format h264 — CAM delivers rgb565\/rgb888\/h264 and VIEW takes gray8\/rgb565/)
  assert.match(errs(product(both, [{ from: 'CAM', to: 'VIEW', format: 'jpeg' }]))[0], /format 'jpeg' is not one of/)
})

test('a sink that needs a route and has none is refused, naming a source to route', () => {
  const p = product([inst('drivers/fx_source', 'CAM'), inst('drivers/fx_writer', 'REC')])
  assert.match(errs(p)[0], /drivers\/fx_writer \(prefix=REC\) takes its frames from a route and has none[\s\S]*- \{ from: CAM, to: REC \}/)
})

/* ── generation ──────────────────────────────────────────────────────── */

const APP_MAIN = `#include "app_driver.h"
{{main_includes}}

extern "C" void app_main(void)
{
{{main_init}}
}
`

function scaffold(t) {
  const root = mkdtempSync(join(tmpdir(), 'zc-gen-frames-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), APP_MAIN)
  writeFileSync(join(base, 'main/CMakeLists.txt'), 'idf_component_register(SRCS "app_main.cpp"\n    PRIV_REQUIRES app_driver\n)\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  mkdirSync(join(base, 'components/app_logic'), { recursive: true })
  writeFileSync(join(base, 'components/app_logic/CMakeLists.txt'), 'idf_component_register(SRCS "app_logic.cpp"\n    PRIV_REQUIRES app_driver\n)\n')
  writeFileSync(join(base, 'partitions.csv'), 'factory, app, factory, 0x10000, 0x100000,\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  for (const b of BLOCKS.values()) {
    mkdirSync(join(templates, 'code_blocks', b.id), { recursive: true })
    writeFileSync(join(templates, 'code_blocks', b.id, 'block.yml'), JSON.stringify(b, null, 2))
  }
  return { paths: { templatesDir: templates, baseFirmwareDir: base }, outDir: join(root, 'out') }
}

test('a routing product gets the pump, asking the source for a shared format at the sink\'s size', async (t) => {
  const { paths, outDir } = scaffold(t)
  const p = product([inst('drivers/fx_source', 'CAM'), inst('drivers/fx_sink', 'VIEW', { width: 224 }), inst('drivers/fx_writer', 'REC')],
    [{ from: 'CAM', to: 'VIEW', fps: 10 }, { from: 'CAM', to: 'REC', format: 'h264' }])
  await generate(paths, { product: p, board: null, chip: 'esp32s3', outDir })

  const cpp = readFileSync(join(outDir, 'components/app_frames/app_frames.cpp'), 'utf-8')
  assert.match(cpp, /#include "fx_source\.h"/)
  // gray8 is the sink's first choice, but the source cannot deliver it: rgb565.
  assert.match(cpp, /\{ "CAM -> VIEW", &fx_frames, view_show, NULL,\s+\{ APP_FRAME_RGB565, \(uint16_t\)\(224\), \(uint16_t\)\(48\), \(uint8_t\)\(10\), "CAM -> VIEW" \} \}/)
  assert.match(cpp, /\{ "CAM -> REC", &fx_frames, rec_show, rec_active,\s+\{ APP_FRAME_H264, \(uint16_t\)\(0\), \(uint16_t\)\(0\), \(uint8_t\)\(0\), "CAM -> REC" \} \}/)
  // The route task can start the camera, so it gets the stack the camera's own start path needs,
  // and a refused set_active leaves the state unchanged so the next pass retries it.
  assert.match(cpp, /xTaskCreate\(zc_frame_route_task, "zc_route", 8192,/)
  assert.match(cpp, /if \(set_err != ESP_OK\) \{[\s\S]*?continue;\s*\}\s*refused = false;\s*first = false;\s*on = want;/)
  const cmake = readFileSync(join(outDir, 'components/app_frames/CMakeLists.txt'), 'utf-8')
  assert.match(cmake, /PRIV_REQUIRES app_config app_fx app_display app_logic/)

  // A source that is not up yet is retried, not given up on.
  assert.match(cpp, /while \(\(err = r->source->open\(&r->want, &h\)\) != ESP_OK\) \{[\s\S]*?vTaskDelay\(pdMS_TO_TICKS\(1000\)\);\s*\}/)
  assert.doesNotMatch(cpp, /vTaskDelete/)

  // The pumps start from logic_start (zc_behaviors_start, after every init), not from app_main.
  const main = readFileSync(join(outDir, 'main/app_main.cpp'), 'utf-8')
  assert.doesNotMatch(main, /frames/)
  const control = readFileSync(join(outDir, 'components/app_logic/control.cpp'), 'utf-8')
  assert.match(control, /#include "app_frames.h"/)
  assert.match(control, /void control_logic_start\(void\)\s*\{[^}]*zc_frame_routes_start\(\);/)
  assert.match(control, /static void zc_frame_routes_start\(void\)\s*\{[^}]*app_frames_start\(\);/)
  assert.match(readFileSync(join(outDir, 'components/app_frames/include/app_frames.h'), 'utf-8'), /void app_frames_start\(void\);/)
  assert.match(readFileSync(join(outDir, 'components/app_logic/CMakeLists.txt'), 'utf-8'), /PRIV_REQUIRES .*app_frames/)
  assert.doesNotMatch(readFileSync(join(outDir, 'main/CMakeLists.txt'), 'utf-8'), /app_frames/)
})

test('a product without routes gets no pump and an untouched app_main', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product: product(both), board: null, chip: 'esp32s3', outDir })
  assert.equal(existsSync(join(outDir, 'components/app_frames')), false)
  const main = readFileSync(join(outDir, 'main/app_main.cpp'), 'utf-8')
  assert.doesNotMatch(main, /frames/)
})

test('generation refuses an unresolved route even without validation', async (t) => {
  const { paths, outDir } = scaffold(t)
  await assert.rejects(
    generate(paths, { product: product(both, [{ from: 'NOPE', to: 'VIEW' }]), board: null, chip: 'esp32s3', outDir }),
    /no instance has the prefix 'NOPE'/,
  )
})

/* ── the real motion detector: a frame sink that reports on the param bus ── */

test('motion_frame_diff needs no framework: it sinks a route and sets its own param', async (t) => {
  const { parse } = await import('yaml')
  const { readdirSync } = await import('node:fs')
  const dir = join(ROOT, 'code_blocks/behaviors/motion_frame_diff')
  const motion = { ...parse(readFileSync(join(dir, 'block.yml'), 'utf-8')), id: 'behaviors/motion_frame_diff', kind: 'behavior' }
  // As the catalog assembles it: driver_params are params typed string, listed in param_refs.
  motion.params = { ...motion.params, ...Object.fromEntries(Object.entries(motion.driver_params).map(([k, v]) => [k, { ...v, type: 'string' }])) }
  motion.param_refs = Object.fromEntries(Object.entries(motion.driver_params).map(([k, v]) => [k, v.type]))
  delete motion.driver_params
  motion.slots = Object.fromEntries(readdirSync(join(dir, 'slots')).map((f) => [f.replace(/\.[ch]$/, ''), readFileSync(join(dir, 'slots', f), 'utf-8')]))
  BLOCKS.set(motion.id, motion)
  t.after(() => BLOCKS.delete(motion.id))
  const p = product([inst('drivers/fx_source', 'CAM'),
    inst('behaviors/motion_frame_diff', 'MOTION', { motion_param: 'APP_DRIVER_PARAM_MOTION' })], [{ from: 'CAM', to: 'MOTION' }])
  assert.deepEqual(validateProduct(p, BLOCKS).errors.map((e) => e.message), [])

  const { paths, outDir } = scaffold(t)
  await generate(paths, { product: p, board: null, chip: 'esp32s3', outDir })
  const logic = readdirSync(join(outDir, 'components/app_logic')).filter((f) => f.endsWith('.cpp'))
    .map((f) => readFileSync(join(outDir, 'components/app_logic', f), 'utf-8')).join('\n')
  assert.match(logic, /app_driver_set_param\(APP_DRIVER_PARAM_MOTION, v, APP_DRIVER_SOURCE_LOCAL\)/)
  assert.match(logic, /esp_err_t motion_show\(const app_frame_t \*frame\)/)
  assert.doesNotMatch(logic, /zc_vision_emit/)
  assert.match(readFileSync(join(outDir, 'components/app_frames/app_frames.cpp'), 'utf-8'), /&fx_frames, motion_show, motion_active/)
})

/* ── a source with a limited number of raw consumers ─────────────────── */

test('one raw route too many for its source is refused, naming the key that would fit it; encoded routes do not count', () => {
  const CAM = { ...SOURCE, id: 'drivers/fx_cam', frame_source: { ...SOURCE.frame_source, max_raw: { sdkconfig: 'CONFIG_FX_BUFFERS', default: 6, minus: 4 } } }
  const blocks = new Map([...BLOCKS, [CAM.id, CAM]])
  const sinks = ['A', 'B', 'C'].map((p) => inst('drivers/fx_sink', p))
  const p = (n, over = {}) => ({
    ...product([inst('drivers/fx_cam', 'CAM'), ...sinks.slice(0, n), inst('drivers/fx_writer', 'REC')],
      [...sinks.slice(0, n).map((s) => ({ from: 'CAM', to: s.prefix })), { from: 'CAM', to: 'REC', format: 'h264' }]),
    ...over,
  })
  const routeErrs = (prod) => validateProduct(prod, blocks).errors.map((e) => e.message).filter((m) => /raw routes/.test(m))
  assert.deepEqual(routeErrs(p(2)), [])
  const m = routeErrs(p(3))
  assert.equal(m.length, 1)
  assert.match(m[0], /CAM feeds 3 raw routes \(to A, B, C\) and has room for 2 \(CONFIG_FX_BUFFERS=6 − 4\) — set extra_sdkconfig CONFIG_FX_BUFFERS: 7 to fit them/)
  assert.deepEqual(routeErrs(p(3, { extra_sdkconfig: { CONFIG_FX_BUFFERS: 7 } })), [])
})

test('a reserve read from Kconfig is subtracted the way the firmware reads it', () => {
  const CAM = { ...SOURCE, id: 'drivers/fx_cam', frame_source: { ...SOURCE.frame_source,
    max_raw: { sdkconfig: 'CONFIG_FX_BUFFERS', default: 6, minus: { sdkconfig: 'CONFIG_FX_RESERVE', default: 2, plus: 2 } } } }
  const blocks = new Map([...BLOCKS, [CAM.id, CAM]])
  const sinks = ['A', 'B'].map((p) => inst('drivers/fx_sink', p))
  const p = (extra) => ({
    ...product([inst('drivers/fx_cam', 'CAM'), ...sinks], sinks.map((s) => ({ from: 'CAM', to: s.prefix }))),
    ...(extra ? { extra_sdkconfig: extra } : {}),
  })
  const routeErrs = (prod) => validateProduct(prod, blocks).errors.map((e) => e.message).filter((m) => /raw routes/.test(m))
  assert.deepEqual(routeErrs(p()), [])
  // A larger reserve leaves room for one: the second route is refused, naming the count that fits it.
  const m = routeErrs(p({ CONFIG_FX_RESERVE: 3 }))
  assert.equal(m.length, 1)
  assert.match(m[0], /has room for 1 \(CONFIG_FX_BUFFERS=6 − 5\) — set extra_sdkconfig CONFIG_FX_BUFFERS: 7/)
})

/* ── declarations, prefixes and the raw-route room's edges ──────────── */

test('a malformed declaration on a routed end is refused, naming the block', () => {
  const BAD = { ...SINK, id: 'drivers/fx_bad_sink', frame_sink: { header: 'app_config.h', component: 'app_display', formats: ['bgr'] } }
  const blocks = new Map([...BLOCKS, [BAD.id, BAD]])
  const m = errs(product([inst('drivers/fx_source', 'CAM'), inst('drivers/fx_bad_sink', 'VIEW')], [{ from: 'CAM', to: 'VIEW' }]), blocks)
  assert.ok(m.some((x) => /drivers\/fx_bad_sink: frame_sink is missing show/.test(x)), m.join('\n'))
  assert.ok(m.some((x) => /drivers\/fx_bad_sink: frame_sink names unknown frame format\(s\) bgr/.test(x)), m.join('\n'))
})

test('two sources sharing one prefix are refused as ambiguous', () => {
  const m = errs(product([inst('drivers/fx_source', 'CAM'), inst('drivers/fx_source', 'CAM'), inst('drivers/fx_sink', 'VIEW')],
    [{ from: 'CAM', to: 'VIEW' }]))
  assert.ok(m.some((x) => /'CAM' names 2 frame sources/.test(x)), m.join('\n'))
})

test('a source no raw route uses is not refused for a negative room', () => {
  const CAM = { ...SOURCE, id: 'drivers/fx_cam', frame_source: { ...SOURCE.frame_source, max_raw: { sdkconfig: 'CONFIG_FX_BUFFERS', default: 6, minus: 4 } } }
  const blocks = new Map([...BLOCKS, [CAM.id, CAM]])
  const p = { ...product([inst('drivers/fx_cam', 'CAM'), inst('drivers/fx_writer', 'REC')], [{ from: 'CAM', to: 'REC', format: 'h264' }]),
    extra_sdkconfig: { CONFIG_FX_BUFFERS: 3 } }
  assert.deepEqual(errs(p, blocks).filter((m) => /raw routes/.test(m)), [])
})

test('generation reads a max_raw key a sdkconfig fragment sets', async (t) => {
  const CAM = { ...SOURCE, id: 'drivers/fx_cam', frame_source: { ...SOURCE.frame_source, max_raw: { sdkconfig: 'CONFIG_FX_BUFFERS', default: 1 } } }
  const MORE = { id: 'sdkconfig-fragments/fx_more', kind: 'sdkconfig-fragment', description: 'more buffers', sdkconfig: { CONFIG_FX_BUFFERS: 3 } }
  BLOCKS.set(CAM.id, CAM); BLOCKS.set(MORE.id, MORE)
  t.after(() => { BLOCKS.delete(CAM.id); BLOCKS.delete(MORE.id) })
  const two = product([inst('drivers/fx_cam', 'CAM'), inst('drivers/fx_sink', 'A'), inst('drivers/fx_sink', 'B')],
    [{ from: 'CAM', to: 'A' }, { from: 'CAM', to: 'B' }])
  const { paths, outDir } = scaffold(t)
  await assert.rejects(generate(paths, { product: two, board: null, chip: 'esp32s3', outDir }), /CAM feeds 2 raw routes/)
  await generate(paths, { product: { ...two, sdkconfig_fragments: ['fx_more'] }, board: null, chip: 'esp32s3', outDir })
  assert.ok(existsSync(join(outDir, 'components/app_frames/app_frames.cpp')))
})
