// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// The BLE HID framework is a media remote AND a keyboard: report id 2 carries
// keyboard keys, and a scene button with ble_hid_key sends one per press.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

test('a scene button sends a keyboard key through a keyboard report', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zc-hid-kb-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tpl = join(root, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const outDir = join(root, 'out')
  const product = {
    id: 'clk', name: 'clk', frameworks: ['ble_hid'],
    instances: [
      { block: 'drivers/momentary_button', prefix: 'NEXTB', cfg: { gpio: 3, position_param: 'APP_DRIVER_PARAM_NEXT' } },
      { block: 'device_types/scene_button', prefix: 'NEXT', cfg: { position_param: 'APP_DRIVER_PARAM_NEXT', ble_hid_key: 79 } },
    ],
  }
  await eng.generate({ templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }, { product, board: null, outDir, chip: 'esp32c3' })
  const cpp = readFileSync(join(outDir, 'components/app_ble_hid/app_ble_hid.cpp'), 'utf8')
  assert.match(cpp, /0x09, 0x06,\s+\/\* Usage \(Keyboard\) \*\/[\s\S]*0x85, 0x02,/)
  // Keys 0-255: a one-byte Logical Maximum 0xFF reads as -1, so it takes two bytes.
  const kb = cpp.slice(cpp.indexOf('/* Usage (Keyboard) */'), cpp.indexOf('/* End Collection */', cpp.indexOf('/* Usage (Keyboard) */')))
  assert.match(kb, /0x26, 0xFF, 0x00,/)
  assert.doesNotMatch(kb, /0x25, 0x[89A-F]/i)
  // The pedal button reports a completed click unless asked for every press.
  const control = readFileSync(join(outDir, 'components/app_logic/control.cpp'), 'utf8')
  assert.match(readFileSync(join(outDir, 'components/app_config/include/app_config.h'), 'utf8'), /#define NEXTB_BUTTON_ON_PRESS_DOWN \(false\)/)
  assert.match(control, /NEXTB_BUTTON_ON_PRESS_DOWN \? BUTTON_PRESS_DOWN : BUTTON_SINGLE_CLICK/)
  // The shared button registry lowers a device's long-press time for a later caller that needs a shorter hold.
  const reg = readFileSync(join(outDir, 'components/app_logic/button_registry.cpp'), 'utf8')
  assert.match(reg, /if \(long_press_ms > 0 && long_press_ms < have\) \{\s+iot_button_set_param\(s_buttons\[i\]\.handle, BUTTON_LONG_PRESS_TIME_MS/)
  assert.match(reg, /s_buttons\[s_button_count\]\.long_press_ms = long_press_ms;/)
  const outDir2 = outDir + '-down'
  product.instances[0].cfg.on_press_down = true
  await eng.generate({ templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }, { product, board: null, outDir: outDir2, chip: 'esp32c3' })
  assert.match(readFileSync(join(outDir2, 'components/app_config/include/app_config.h'), 'utf8'), /#define NEXTB_BUTTON_ON_PRESS_DOWN \(true\)/)
  assert.match(cpp, /void zc_ble_hid_send_key\(uint8_t keycode, uint8_t modifiers\)/)
  assert.match(cpp, /esp_hidd_dev_input_set\(s_hid_dev, 0, 2, report, 8\)/)
  assert.match(cpp, /if \(79 != 0\) \{\s*zc_ble_hid_send_key\(\(uint8_t\)79, 0\);/)
})
