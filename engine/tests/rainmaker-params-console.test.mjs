// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * A RainMaker product answers `zc params` on its console (a framework
 * default), so the studio's phone page can drive the virtual device: the
 * command is registered with the node's features, before RainMaker starts; a
 * write goes through RainMaker's own set-params handling; and the component
 * that registers it requires the console. A product that excludes it carries
 * none of it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'zc-rmpc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tpl = join(root, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }
  let n = 0
  return async (product) => {
    const outDir = join(root, `out-${n++}`)
    await eng.generate(paths, { product, board: null, outDir, chip: 'esp32c6' })
    return (p) => readFileSync(join(outDir, p), 'utf8')
  }
}

const LIGHT = {
  id: 'params-console-test', name: 'Lamp', description: 'test', frameworks: ['rainmaker'],
  instances: [
    { block: 'drivers/ws2812_strip', prefix: 'LED', cfg: { gpio: 8, num_leds: 1, hue_param: 'APP_DRIVER_PARAM_HUE', saturation_param: 'APP_DRIVER_PARAM_SATURATION', brightness_param: 'APP_DRIVER_PARAM_BRIGHTNESS' } },
    { block: 'device_types/color_light', prefix: 'LIGHT', cfg: { label: 'Lamp' } },
  ],
}

test('every RainMaker product answers zc params, registered before RainMaker starts', async (t) => {
  const gen = setup(t)
  const read = await gen(LIGHT)
  const cpp = read('components/app_rainmaker/app_rainmaker.cpp')
  const at = (s) => { const i = cpp.indexOf(s); assert.ok(i >= 0, `missing: ${s}`); return i }
  assert.ok(at('.command = "zc"') < at('esp_rmaker_start()'))
  assert.ok(at('esp_rmaker_node_init(') < at('esp_console_cmd_register(&zc_params_console_c)'))
  assert.ok(cpp.includes('esp_rmaker_handle_set_params(argv[4], strlen(argv[4]), ESP_RMAKER_REQ_SRC_LOCAL)'))
  assert.match(cpp, /printf\("ZC1 \{\\"report\\":%s\}\\n", now\)/)
  assert.match(read('components/app_rainmaker/CMakeLists.txt'), /PRIV_REQUIRES[^\n]*\bconsole\b/)
})

test('a product that excludes it carries none of it', async (t) => {
  const gen = setup(t)
  // console_rainmaker is the framework's other console default, and asks for
  // the same component: leave both out to see what this block alone adds.
  const read = await gen({
    ...LIGHT,
    exclude: ['behaviors/zc_params_console', 'behaviors/console_rainmaker'],
  })
  const cpp = read('components/app_rainmaker/app_rainmaker.cpp')
  assert.ok(!cpp.includes('zc_params_console'))
  assert.doesNotMatch(read('components/app_rainmaker/CMakeLists.txt'), /\bconsole\b/)
})
