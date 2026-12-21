// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// The Matter helper headers ship only when something may include them.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const INC = 'components/app_matter/include'
const HELPERS = ['zc_matter_delegates.h', 'zc_matter_color.h', 'zc_matter_fan.h']

const root = mkdtempSync(join(tmpdir(), 'zc-helpers-'))
after(() => rmSync(root, { recursive: true, force: true }))
const tpl = join(root, 'templates')
execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
  '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }

let n = 0
async function helpers(instances) {
  const outDir = join(root, `out-${n++}`)
  await eng.generate(paths, { product: { id: 'p', name: 'p', frameworks: ['matter'], instances }, board: null, outDir, chip: 'esp32c6' })
  assert.ok(existsSync(join(outDir, INC, 'app_matter.h')))
  return HELPERS.filter((h) => existsSync(join(outDir, INC, h)))
}

const light = { block: 'device_types/light', prefix: 'LIGHT' }

test('blocks that wire every endpoint keep only the helpers they include', async () => {
  assert.deepEqual(await helpers([light]), [])
  assert.deepEqual(await helpers([{ block: 'device_types/color_light', prefix: 'CUBE' }]), ['zc_matter_color.h'])
  assert.deepEqual(await helpers([{ block: 'device_types/dish_washer', prefix: 'DISH' }]), ['zc_matter_delegates.h'])
  assert.deepEqual(await helpers([{ block: 'device_types/fan', prefix: 'FAN' }]), ['zc_matter_fan.h'])
})

test('all helpers stay while the product code wires an endpoint', async () => {
  // refrigerator is endpoint_only: the product writes its delegate.
  assert.deepEqual(await helpers([light, { block: 'device_types/refrigerator', prefix: 'FRIDGE' }]), HELPERS)
  // No block creates an endpoint.
  assert.deepEqual(await helpers([]), HELPERS)
})
