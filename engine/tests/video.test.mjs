#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for named video streams — a block that provides one
 * (`provides_video:`) and the blocks that read it by name (`reads_video:`);
 * app_frame.h has the contract.
 *
 * What each test is really guarding:
 *
 *   - a reader naming a stream nothing provides is refused at VALIDATION with
 *     the streams the product does have — the failure it replaces is a screen
 *     that stays black on the bench;
 *   - a stream has ONE provider, unlike a driver param;
 *   - the generator writes the pump only for a product where something reads
 *     video, so every other product's tree is byte-identical;
 *   - the pump asks the provider for what the READER wants (a format both
 *     support, the reader's rendered size and rate), which is what lets a
 *     converting provider do the work.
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

const named = (key, value) => ({ [key]: { type: 'string', default: value } })
const SOURCE = {
  id: 'drivers/fx_source', kind: 'driver', description: 'provides video',
  params: named('output_video', 'CAMERA'),
  provides_video: { name: '{{cfg.output_video}}', symbol: 'fx_frames', header: 'fx_source.h', component: 'app_fx', formats: ['rgb565', 'rgb888', 'h264'] },
}
/* Product code may hand it frames instead: the name is optional. */
const SCREEN = {
  id: 'drivers/fx_screen', kind: 'driver', description: 'reads video',
  params: { ...named('input_video', ''), width: { type: 'int', default: 64 }, height: { type: 'int', default: 48 }, fps: { type: 'int', default: 0 } },
  reads_video: {
    name: '{{cfg.input_video}}', show: '{{prefix_lc}}_show', header: 'app_config.h', component: 'app_display',
    formats: ['gray8', 'rgb565'], width: '{{cfg.width}}', height: '{{cfg.height}}', fps: '{{cfg.fps}}',
  },
}
const GREY = { ...SCREEN, id: 'drivers/fx_grey', reads_video: { ...SCREEN.reads_video, formats: ['gray8'] } }
/* Encoded, and it has no other input: the name is required. */
const WRITER = {
  id: 'drivers/fx_writer', kind: 'driver', description: 'records video',
  params: { input_video: { type: 'string', required: true } },
  reads_video: { name: '{{cfg.input_video}}', show: '{{prefix_lc}}_show', active: '{{prefix_lc}}_active', header: 'app_config.h', component: 'app_logic', formats: ['h264'] },
}
/* A stage: reads one stream, provides another. */
const STAGE = {
  id: 'drivers/fx_stage', kind: 'driver', description: 'draws on video',
  params: { input_video: { type: 'string', required: true }, output_video: { type: 'string', required: true } },
  reads_video: { name: '{{cfg.input_video}}', show: '{{prefix_lc}}_show', header: 'app_config.h', component: 'app_logic', formats: ['rgb565'] },
  provides_video: { name: '{{cfg.output_video}}', symbol: '{{prefix_lc}}_frames', header: 'app_config.h', component: 'app_logic', formats: ['rgb565'] },
}

const BLOCKS = new Map([SOURCE, SCREEN, GREY, WRITER, STAGE].map((b) => [b.id, b]))

const product = (...instances) => ({
  id: 'fx-product', name: 'fx', description: 'fx', keywords: [], frameworks: [], instances,
})
const inst = (block, prefix, cfg = {}) => ({ block, prefix, cfg })
const cam = (cfg) => inst('drivers/fx_source', 'CAM', cfg)
const screen = (prefix, cfg) => inst('drivers/fx_screen', prefix, { input_video: 'CAMERA', ...cfg })
const writer = (cfg = { input_video: 'CAMERA' }) => inst('drivers/fx_writer', 'REC', cfg)

const errs = (p, blocks = BLOCKS) => validateProduct(p, blocks).errors.map((e) => e.message)
const warns = (p) => validateProduct(p, BLOCKS).warnings.map((e) => e.message).filter((m) => /video/.test(m))

/* ── validation ──────────────────────────────────────────────────────── */

test('blocks join on the stream\'s name, whatever the provider\'s prefix', () => {
  const p = product(cam(), screen('VIEW'), writer())
  assert.deepEqual(errs(p), [])
  assert.deepEqual(warns(p), [])
})

test('a name nothing provides is refused, naming the streams the product has', () => {
  const m = errs(product(cam(), screen('VIEW', { input_video: 'CAM' })))
  assert.equal(m.length, 1)
  assert.match(m[0], /drivers\/fx_screen \(prefix=VIEW\): cfg\.input_video names 'CAM', a video stream nothing provides — this product has: CAMERA \(drivers\/fx_source\)/)
  assert.match(errs(product(screen('VIEW')))[0], /nothing provides — this product has: \(none\)/)
})

test('two providers of one name are refused; each under its own name is fine', () => {
  const second = (cfg) => inst('drivers/fx_source', 'CAM2', cfg)
  const m = errs(product(cam(), second(), screen('VIEW')))
  assert.equal(m.length, 1)
  assert.match(m[0], /video 'CAMERA' is provided by 2 blocks: drivers\/fx_source \(prefix=CAM\), drivers\/fx_source \(prefix=CAM2\).*cfg\.output_video/)
  assert.deepEqual(errs(product(cam(), second({ output_video: 'THERMAL' }), screen('VIEW', { input_video: 'THERMAL' }))), [])
})

test('a reader and a provider with no format in common are refused', () => {
  const m = errs(product(cam(), inst('drivers/fx_grey', 'G', { input_video: 'CAMERA' })))
  assert.equal(m.length, 1)
  assert.match(m[0], /video 'CAMERA': drivers\/fx_source \(prefix=CAM\) delivers rgb565\/rgb888\/h264 and drivers\/fx_grey \(prefix=G\) takes gray8 — nothing in common/)
})

test('a reader with no other input must name a stream', () => {
  const missing = errs(product(cam(), writer({})))
  assert.deepEqual(missing, ['drivers/fx_writer (prefix=REC): missing required cfg.input_video'])
  const empty = errs(product(cam(), writer({ input_video: '' })))
  assert.equal(empty.length, 1)
  assert.match(empty[0], /has no other input than cfg\.input_video — name one of this product's video streams: CAMERA/)
})

test('an optional reader left without a stream is warned about only where there is one to read', () => {
  const idle = screen('VIEW', { input_video: '' })
  assert.deepEqual(errs(product(cam(), idle)), [])
  const w = warns(product(cam(), idle))
  assert.equal(w.length, 1)
  assert.match(w[0], /VIEW\) reads no video stream, so it shows nothing unless product code hands it frames — set cfg\.input_video to read one: CAMERA/)
  assert.deepEqual(warns(product(idle)), [])
})

test('a rate the pump cannot hold is refused', () => {
  for (const fps of [300, -1, 2.5]) {
    assert.match(errs(product(cam(), screen('VIEW', { fps }))).join('\n'), /VIEW\): cfg\.fps must be a whole number from 0 .* to 255/)
  }
  for (const fps of [0, 10, 255]) assert.deepEqual(errs(product(cam(), screen('VIEW', { fps }))), [])
})

const routed = () => ({ ...product(cam(), screen('VIEW', { input_video: '' })), frame_routes: [{ from: 'CAM', to: 'VIEW' }] })

test('frame_routes: is refused, saying what to write instead', () => {
  assert.match(errs(routed()).join('\n'), /'frame_routes:' is not a product key .*input_video: CAMERA/)
  assert.ok(!validateProduct(routed(), BLOCKS).warnings.some((w) => /frame_routes/.test(w.message)), 'said once')
})

test('a stage reads one stream and provides another', () => {
  const boxes = inst('drivers/fx_stage', 'BOXES', { input_video: 'CAMERA', output_video: 'CAMERA_BOXES' })
  assert.deepEqual(errs(product(cam(), boxes, screen('VIEW', { input_video: 'CAMERA_BOXES' }))), [])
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

test('a product that reads video gets the pump, asking the provider for a shared format at the reader\'s size', async (t) => {
  const { paths, outDir } = scaffold(t)
  const p = product(cam(), screen('VIEW', { width: 224, fps: 10 }), writer())
  await generate(paths, { product: p, board: null, chip: 'esp32s3', outDir })

  const cpp = readFileSync(join(outDir, 'components/app_frames/app_frames.cpp'), 'utf-8')
  assert.match(cpp, /#include "fx_source\.h"/)
  // gray8 is the screen's first choice, but the provider cannot deliver it: rgb565.
  assert.match(cpp, /\{ "CAMERA -> VIEW", &fx_frames, view_show, NULL,\s+\{ APP_FRAME_RGB565, \(uint16_t\)\(224\), \(uint16_t\)\(48\), \(uint8_t\)\(10\), "CAMERA -> VIEW" \} \}/)
  assert.match(cpp, /\{ "CAMERA -> REC", &fx_frames, rec_show, rec_active,\s+\{ APP_FRAME_H264, \(uint16_t\)\(0\), \(uint16_t\)\(0\), \(uint8_t\)\(0\), "CAMERA -> REC" \} \}/)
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
  assert.match(control, /void control_logic_start\(void\)\s*\{[^}]*zc_video_streams_start\(\);/)
  assert.match(control, /static void zc_video_streams_start\(void\)\s*\{[^}]*app_frames_start\(\);/)
  assert.match(readFileSync(join(outDir, 'components/app_frames/include/app_frames.h'), 'utf-8'), /void app_frames_start\(void\);/)
  assert.match(readFileSync(join(outDir, 'components/app_logic/CMakeLists.txt'), 'utf-8'), /PRIV_REQUIRES .*app_frames/)
  assert.doesNotMatch(readFileSync(join(outDir, 'main/CMakeLists.txt'), 'utf-8'), /app_frames/)
})

test('a product where nothing reads video gets no pump and an untouched app_main', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product: product(cam(), screen('VIEW', { input_video: '' })), board: null, chip: 'esp32s3', outDir })
  assert.equal(existsSync(join(outDir, 'components/app_frames')), false)
  const main = readFileSync(join(outDir, 'main/app_main.cpp'), 'utf-8')
  assert.doesNotMatch(main, /frames/)
})

test('generation refuses a name nothing provides even without validation', async (t) => {
  const { paths, outDir } = scaffold(t)
  await assert.rejects(
    generate(paths, { product: product(cam(), screen('VIEW', { input_video: 'NOPE' })), board: null, chip: 'esp32s3', outDir }),
    /'NOPE', a video stream nothing provides/,
  )
  await assert.rejects(generate(paths, { product: routed(), board: null, chip: 'esp32s3', outDir }), /'frame_routes:' is not a product key/)
})

/* ── the real motion detector and camera ─────────────────────────────── */

test('motion_frame_diff needs no framework: it reads a stream and sets its own param', async (t) => {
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
  const p = product(cam(), inst('behaviors/motion_frame_diff', 'MOTION', { input_video: 'CAMERA', motion_param: 'APP_DRIVER_PARAM_MOTION' }))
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

test('the catalog\'s camera provides CAMERA unless a product renames it', async () => {
  const { parse } = await import('yaml')
  const camera = parse(readFileSync(join(ROOT, 'code_blocks/device_types/camera/block.yml'), 'utf-8'))
  assert.equal(camera.provides_video.name, '{{cfg.output_video}}')
  assert.equal(camera.params.output_video.default, 'CAMERA')
})

/* ── a provider with a limited number of raw readers ─────────────────── */

const limited = (max_raw) => {
  const CAM = { ...SOURCE, provides_video: { ...SOURCE.provides_video, max_raw } }
  return new Map([...BLOCKS, [CAM.id, CAM]])
}

test('one raw reader too many is refused, naming the key that would fit it; encoded readers do not count', () => {
  const blocks = limited({ sdkconfig: 'CONFIG_FX_BUFFERS', default: 6, minus: 4 })
  const p = (n, extra) => ({
    ...product(cam(), ...['A', 'B', 'C'].slice(0, n).map((x) => screen(x)), writer()),
    ...(extra ? { extra_sdkconfig: extra } : {}),
  })
  assert.deepEqual(errs(p(2), blocks), [])
  const m = errs(p(3), blocks)
  assert.equal(m.length, 1)
  assert.match(m[0], /video 'CAMERA' has 3 raw readers \(A, B, C\) and room for 2 \(CONFIG_FX_BUFFERS=6 − 4\) — set extra_sdkconfig CONFIG_FX_BUFFERS: 7 to fit them/)
  assert.deepEqual(errs(p(3, { CONFIG_FX_BUFFERS: 7 }), blocks), [])
})

test('a reserve read from Kconfig is subtracted the way the firmware reads it', () => {
  const blocks = limited({ sdkconfig: 'CONFIG_FX_BUFFERS', default: 6, minus: { sdkconfig: 'CONFIG_FX_RESERVE', default: 2, plus: 2 } })
  const p = product(cam(), screen('A'), screen('B'))
  assert.deepEqual(errs(p, blocks), [])
  // A larger reserve leaves room for one: the second reader is refused, naming the count that fits it.
  const m = errs({ ...p, extra_sdkconfig: { CONFIG_FX_RESERVE: 3 } }, blocks)
  assert.equal(m.length, 1)
  assert.match(m[0], /room for 1 \(CONFIG_FX_BUFFERS=6 − 5\) — set extra_sdkconfig CONFIG_FX_BUFFERS: 7/)
})

test('a provider nobody reads raw is not refused for a negative room', () => {
  const blocks = limited({ sdkconfig: 'CONFIG_FX_BUFFERS', default: 6, minus: 4 })
  assert.deepEqual(errs({ ...product(cam(), writer()), extra_sdkconfig: { CONFIG_FX_BUFFERS: 3 } }, blocks), [])
})

test('generation reads a max_raw key a sdkconfig fragment sets', async (t) => {
  const CAM = { ...SOURCE, id: 'drivers/fx_cam', provides_video: { ...SOURCE.provides_video, max_raw: { sdkconfig: 'CONFIG_FX_BUFFERS', default: 1 } } }
  const MORE = { id: 'sdkconfig-fragments/fx_more', kind: 'sdkconfig-fragment', description: 'more buffers', sdkconfig: { CONFIG_FX_BUFFERS: 3 } }
  BLOCKS.set(CAM.id, CAM); BLOCKS.set(MORE.id, MORE)
  t.after(() => { BLOCKS.delete(CAM.id); BLOCKS.delete(MORE.id) })
  const two = product(inst('drivers/fx_cam', 'CAM'), screen('A'), screen('B'))
  const { paths, outDir } = scaffold(t)
  await assert.rejects(generate(paths, { product: two, board: null, chip: 'esp32s3', outDir }), /'CAMERA' has 2 raw readers/)
  await generate(paths, { product: { ...two, sdkconfig_fragments: ['fx_more'] }, board: null, chip: 'esp32s3', outDir })
  assert.ok(existsSync(join(outDir, 'components/app_frames/app_frames.cpp')))
})

/* ── declarations ────────────────────────────────────────────────────── */

test('a malformed declaration is refused, naming the block', () => {
  const BAD = { ...SCREEN, id: 'drivers/fx_bad', reads_video: { name: 'CAMERA', header: 'app_config.h', component: 'app_display', formats: ['bgr'] } }
  const m = errs(product(cam(), inst('drivers/fx_bad', 'VIEW')), new Map([...BLOCKS, [BAD.id, BAD]]))
  assert.ok(m.some((x) => /drivers\/fx_bad: reads_video\.name must be \{\{cfg\.<param>\}\}/.test(x)), m.join('\n'))
  assert.ok(m.some((x) => /drivers\/fx_bad: reads_video is missing show/.test(x)), m.join('\n'))
  assert.ok(m.some((x) => /drivers\/fx_bad: reads_video names unknown frame format\(s\) bgr/.test(x)), m.join('\n'))
})
