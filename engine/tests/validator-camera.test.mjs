#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the camera-stack composition rules. Each one refuses a
 * product that validates, builds, links and boots and is then broken on the
 * device:
 *
 *   1. two camera owners (`owns_camera`)    → a second esp_camera_init() is a
 *      use-after-free in an ISR
 *   2. a framework riding another's network set to bring Wi-Fi up as well →
 *      netif and the driver initialised twice
 *
 * Standalone: node's built-in runner against engine/dist, inline fixtures.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { validateProduct } = await import(join(ROOT, 'engine/dist/index.js'))

/* ── fixtures ────────────────────────────────────────────────────────── */

const fw = (id, extra = {}) => [`frameworks/${id}`, { id: `frameworks/${id}`, kind: 'framework', description: id, ...extra }]

const BLOCKS = new Map([
  fw('vision'),
  fw('webrtc', { requires_frameworks: ['vision'] }),
  fw('rainmaker'),
  fw('ml'),
  ['device_types/camera', {
    id: 'device_types/camera', kind: 'device_type', description: 'camera',
    requires_frameworks: ['vision'], owns_camera: true,
    slots: { vision_camera_cfg: '/* profile */' },
  }],
  ['drivers/fx_own_camera', {
    id: 'drivers/fx_own_camera', kind: 'driver', description: 'runs esp_camera_init itself',
    owns_camera: true,
  }],
  ['drivers/fx_detector', {
    id: 'drivers/fx_detector', kind: 'driver', description: 'a raw sink',
    requires_frameworks: ['vision'],
  }],
])

const product = (instances, over = {}) => ({
  id: 'fx-product', name: 'fx', description: 'fx', keywords: [], frameworks: [], instances, ...over,
})
const inst = (block, prefix = 'X') => ({ block, prefix, cfg: {} })

const errs = (p) => validateProduct(p, BLOCKS).errors.map((e) => e.message)
const warns = (p) => validateProduct(p, BLOCKS).warnings.map((e) => e.message)

/* ── 1. one camera owner ─────────────────────────────────────────────── */

test('one camera owner is fine', () => {
  const p = product([inst('device_types/camera'), inst('drivers/fx_detector', 'D')], { frameworks: ['vision'] })
  assert.deepEqual(errs(p).filter((m) => /camera owners/.test(m)), [])
})

test('two instances of the camera device type are refused', () => {
  const p = product([inst('device_types/camera', 'A'), inst('device_types/camera', 'B')], { frameworks: ['vision'] })
  const m = errs(p).filter((x) => /camera owners/.test(x))
  assert.equal(m.length, 1)
  assert.match(m[0], /2 camera owners composed/)
})

test('a block that opens its own camera is a second owner', () => {
  const p = product([inst('device_types/camera'), inst('drivers/fx_own_camera', 'O')], { frameworks: ['vision', 'ml'] })
  const m = errs(p).filter((x) => /camera owners/.test(x))
  assert.equal(m.length, 1)
  assert.match(m[0], /device_types\/camera, drivers\/fx_own_camera/)
})

test('two frameworks either side declares incompatible are refused once, as a pair', () => {
  const blocks = new Map([...BLOCKS, fw('espnow', { incompatible_frameworks: ['webrtc'] })])
  const m = validateProduct(product([inst('device_types/camera')], { frameworks: ['vision', 'webrtc', 'espnow'] }), blocks)
    .errors.map((e) => e.message).filter((x) => /cannot be combined yet/.test(x))
  assert.deepEqual(m, ['frameworks espnow and webrtc cannot be combined yet. Pick one of them.'])
})

test('a camera that is a framework default names itself and exclude: as the way out', () => {
  const blocks = new Map([...BLOCKS, fw('vision', { defaults: ['device_types/camera'] })])
  const m = validateProduct(product([inst('drivers/fx_own_camera', 'OWN')], { frameworks: ['vision'] }), blocks)
    .errors.map((e) => e.message).filter((x) => /camera owners/.test(x))
  assert.equal(m.length, 1)
  assert.match(m[0], /device_types\/camera is a default of the product's frameworks; add exclude: \[device_types\/camera\]/)
  // with the exclude, the product's own camera is the one owner
  const ok = validateProduct(product([inst('drivers/fx_own_camera', 'OWN')], { frameworks: ['vision'], exclude: ['device_types/camera'] }), blocks)
    .errors.map((e) => e.message).filter((x) => /camera owners/.test(x))
  assert.deepEqual(ok, [])
})

test('a removed block is answered with the block that replaced it', () => {
  const blocks = new Map([['drivers/new_motion', { id: 'drivers/new_motion', kind: 'driver', description: 'Motion read from the camera.', replaces: ['drivers/old_motion'] }]])
  const p = { id: 'p', name: 'p', description: 'p', frameworks: [], instances: [{ block: 'drivers/old_motion', prefix: 'M', cfg: {} }] }
  const m = validateProduct(p, blocks).errors.map((e) => e.message)
  assert.ok(m.some((x) => /unknown block 'drivers\/old_motion' — it was replaced by drivers\/new_motion: Motion read from the camera\./.test(x)), m.join('\n'))
})

test('a removed block is answered with the replacing block\'s migration note when it has one', () => {
  const blocks = new Map([['drivers/new_motion', { id: 'drivers/new_motion', kind: 'driver', description: 'Motion read from the camera.',
    replaces: ['drivers/old_motion'], replaces_note: 'route the camera to it instead.' }]])
  const p = { id: 'p', name: 'p', description: 'p', frameworks: [], instances: [{ block: 'drivers/old_motion', prefix: 'M', cfg: {} }] }
  const m = validateProduct(p, blocks).errors.map((e) => e.message)
  assert.ok(m.some((x) => /replaced by drivers\/new_motion: route the camera to it instead\.$/.test(x)), m.join('\n'))
})

test('the motion detector\'s migration note names every chip vision builds for', async () => {
  // The note is what a product still naming a removed camera driver is told.
  // Naming fewer chips than vision claims sends an ESP32-P4 owner to an S3.
  const { readFileSync } = await import('node:fs')
  const { parse } = await import('yaml')
  const read = (p) => parse(readFileSync(join(ROOT, 'code_blocks', p, 'block.yml'), 'utf-8'))
  const note = String(read('behaviors/motion_frame_diff').replaces_note)
  for (const chip of read('frameworks/vision').chips) {
    const name = `ESP32-${chip.replace(/^esp32/, '').toUpperCase()}`
    assert.ok(note.includes(name), `replaces_note does not name ${name}: ${note}`)
  }
  assert.doesNotMatch(note, /S3 only/)
})
