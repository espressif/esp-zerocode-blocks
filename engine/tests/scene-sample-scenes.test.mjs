// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A `ui: scene` sample may carry its own screens (scenes/*.json beside its
// product.yml): the engine writes them into the tree in place of the seed
// main.json, and still writes the seed when the sample names no main.json.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const panel = { block: 'drivers/display_st7789_spi', prefix: 'LCD', cfg: { sclk_gpio: 12, mosi_gpio: 11, dc_gpio: 9, cs_gpio: 10, hres: 240, vres: 240 } }

test('a scene sample\'s own screens are written in place of the seed', async () => {
  const tpl = join(mkdtempSync(join(tmpdir(), 'zc-gen-')), 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const main = '{ "screen": "main", "w": 240, "h": 240, "objects": [] }\n'
  const weather = '{ "screen": "weather", "w": 240, "h": 240, "objects": [] }\n'
  mkdirSync(join(tpl, 'product_configurations/gallery/scenes'), { recursive: true })
  writeFileSync(join(tpl, 'product_configurations/gallery/scenes/main.json'), main)
  writeFileSync(join(tpl, 'product_configurations/gallery/scenes/weather.json'), weather)
  writeFileSync(join(tpl, 'product_configurations/gallery/scenes/notes.txt'), 'not a scene')
  mkdirSync(join(tpl, 'product_configurations/onlyweather/scenes'), { recursive: true })
  writeFileSync(join(tpl, 'product_configurations/onlyweather/scenes/weather.json'), weather)
  const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }
  const out = mkdtempSync(join(tmpdir(), 'zc-out-'))
  try {
    // Both screens, the sample's main instead of the seed, and only .json files.
    const gallery = { id: 'gallery', name: 'g', frameworks: ['display'], ui: 'scene', instances: [panel] }
    await eng.generate(paths, { product: gallery, board: null, outDir: join(out, 'g'), chip: 'esp32c6' })
    assert.equal(readFileSync(join(out, 'g/scenes/main.json'), 'utf8'), main)
    assert.equal(readFileSync(join(out, 'g/scenes/weather.json'), 'utf8'), weather)
    assert.ok(!existsSync(join(out, 'g/scenes/notes.txt')))
    assert.ok(existsSync(join(out, 'g/scenes/README.md')))
    // No main.json of its own: the seed is still written beside the sample's screen.
    const only = { id: 'onlyweather', name: 'o', frameworks: ['display'], ui: 'scene', instances: [panel] }
    await eng.generate(paths, { product: only, board: null, outDir: join(out, 'o'), chip: 'esp32c6' })
    assert.match(readFileSync(join(out, 'o/scenes/main.json'), 'utf8'), /"screen": "main"/)
    assert.match(readFileSync(join(out, 'o/scenes/main.json'), 'utf8'), /ZeroCode AI/)
    assert.equal(readFileSync(join(out, 'o/scenes/weather.json'), 'utf8'), weather)
    // A sample with no scenes/ gets the seed alone, as before.
    const plain = { id: 'plain', name: 'p', frameworks: ['display'], ui: 'scene', instances: [panel] }
    await eng.generate(paths, { product: plain, board: null, outDir: join(out, 'p'), chip: 'esp32c6' })
    assert.match(readFileSync(join(out, 'p/scenes/main.json'), 'utf8'), /ZeroCode AI/)
    assert.ok(!existsSync(join(out, 'p/scenes/weather.json')))
  } finally {
    rmSync(dirname(tpl), { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }
})
