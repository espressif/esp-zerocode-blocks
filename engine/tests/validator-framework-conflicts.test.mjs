// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// Framework pairs that boot into an abort or a dead radio are refused, in
// either order, with the reason the framework blocks give
// (incompatible_frameworks + incompatible_reasons, the one source), and every
// other mix the catalog uses still passes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { validateProduct } from '../dist/validator.js'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const FW_DIR = join(ROOT, 'code_blocks/frameworks')
const FRAMEWORKS = readdirSync(FW_DIR).filter((f) => existsSync(join(FW_DIR, f, 'block.yml')))
const blocks = new Map([['behaviors/x', { id: 'behaviors/x', kind: 'behavior', slots: {} }]])
for (const f of FRAMEWORKS) {
  const b = parse(readFileSync(join(FW_DIR, f, 'block.yml'), 'utf-8'))
  blocks.set(`frameworks/${f}`, { ...b, id: `frameworks/${f}`, kind: 'framework' })
}
const conflicts = (frameworks) => validateProduct({ id: 'p', frameworks, instances: [{ block: 'behaviors/x', prefix: 'X' }] }, blocks)
  .errors.map((e) => e.message).filter((m) => /cannot be combined yet/.test(m))

test('matter + rainmaker is refused in either order, as not supported YET', () => {
  assert.equal(conflicts(['matter', 'rainmaker']).length, 1)
  assert.equal(conflicts(['rainmaker', 'matter']).length, 1)
  // The pair works upstream (RainMaker joining through Matter): the message
  // must not read as impossible, and must still say what to do instead.
  const [m] = conflicts(['matter', 'rainmaker'])
  assert.match(m, /frameworks matter and rainmaker cannot be combined yet/)
  assert.match(m, /does not build yet/)
  assert.match(m, /Pick one of them\./)
})

test('ble_mesh beside matter or rainmaker is refused', () => {
  assert.match(conflicts(['matter', 'ble_mesh'])[0], /NimBLE/)
  assert.match(conflicts(['ble_mesh', 'rainmaker'])[0], /NimBLE/)
})

test('a pair declared on one side only is refused from either side', () => {
  // zigbee lists espnow; espnow does not list zigbee.
  assert.equal(conflicts(['zigbee', 'espnow']).length, 1)
  assert.equal(conflicts(['espnow', 'zigbee']).length, 1)
})

test('combinations the catalog ships are untouched', () => {
  for (const mix of [['matter', 'mqtt'], ['rainmaker', 'aws_iot'], ['ble_mesh'], ['matter', 'mqtt', 'display', 'webui', 'sound'], ['webui', 'agents']]) {
    assert.deepEqual(conflicts(mix), [], mix.join('+'))
  }
})

test('every product in product_configurations is free of refused pairs', () => {
  const dir = join(ROOT, 'product_configurations')
  for (const p of readdirSync(dir)) {
    const file = join(dir, p, 'product.yml')
    if (!existsSync(file)) continue
    const frameworks = parse(readFileSync(file, 'utf-8'))?.frameworks ?? []
    assert.deepEqual(conflicts(frameworks), [], p)
  }
})

test('a framework requirement names every framework missing', () => {
  const b = new Map(blocks)
  b.set('behaviors/needs_two', { id: 'behaviors/needs_two', kind: 'behavior', slots: {}, requires_frameworks: ['mqtt', 'webui'] })
  const r = validateProduct({ id: 'p', frameworks: ['mqtt'], instances: [{ block: 'behaviors/needs_two', prefix: 'N' }] }, b)
  assert.ok(r.errors.some((e) => /behaviors\/needs_two works only with the webui framework/.test(e.message)), JSON.stringify(r.errors))
})
