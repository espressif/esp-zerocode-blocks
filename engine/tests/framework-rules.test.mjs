// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// What a framework says about the others in a product (with_frameworks,
// partition_table), the camera a vision product gets by default, and what the
// board manager leaves alone for a framework that drives a board device itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const product = (over = {}) => ({
  id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: [], instances: [], ...over,
})

const WEBRTC = {
  id: 'frameworks/webrtc', kind: 'framework', partition_table: '8mb-camera', requires_frameworks: ['vision'],
  with_frameworks: [
    { any: ['rainmaker', 'mqtt'], extra_sdkconfig: { CONFIG_APP_WEBRTC_NETWORK_EXTERNAL: 'y' } },
  ],
}
const VISION = { id: 'frameworks/vision', kind: 'framework', partition_table: '8mb-camera', defaults: ['device_types/camera'] }
const RAINMAKER = { id: 'frameworks/rainmaker', kind: 'framework' }
const fw = (names) => new Map(names.map((n) => [n, { webrtc: WEBRTC, vision: VISION, rainmaker: RAINMAKER }[n]]))

test('a framework inits after the ones it requires, whatever order the product lists', () => {
  const out = eng.applyFrameworkRules(product({ frameworks: ['webrtc', 'rainmaker', 'vision'] }), fw(['webrtc', 'rainmaker', 'vision']))
  assert.deepEqual(out.frameworks, ['rainmaker', 'vision', 'webrtc'])
})

test('an order that is already right is left exactly as given', () => {
  const given = product({ frameworks: ['vision', 'webrtc'], partition_table: '16mb' })
  assert.equal(eng.applyFrameworkRules(given, fw(['vision', 'webrtc'])), given)
})

test('a pairing adds its sdkconfig as a layer of its own, under the product\'s keys', () => {
  const added = eng.applyFrameworkRules(product({ frameworks: ['rainmaker', 'vision', 'webrtc'] }), fw(['rainmaker', 'vision', 'webrtc']))
  assert.equal(added.derived_sdkconfig.CONFIG_APP_WEBRTC_NETWORK_EXTERNAL, 'y')
  assert.equal(added.extra_sdkconfig, undefined)
  // the product's own key stays the product's; the generator puts it last
  const kept = eng.applyFrameworkRules(
    product({ frameworks: ['rainmaker', 'vision', 'webrtc'], extra_sdkconfig: { CONFIG_APP_WEBRTC_NETWORK_EXTERNAL: 'n' } }),
    fw(['rainmaker', 'vision', 'webrtc']))
  assert.equal(kept.extra_sdkconfig.CONFIG_APP_WEBRTC_NETWORK_EXTERNAL, 'n')
  assert.equal(kept.derived_sdkconfig.CONFIG_APP_WEBRTC_NETWORK_EXTERNAL, 'y')
  const alone = eng.applyFrameworkRules(product({ frameworks: ['vision', 'webrtc'] }), fw(['vision', 'webrtc']))
  assert.equal(alone.derived_sdkconfig, undefined)
})

test("a framework's partition table is used only when the product names none", () => {
  assert.equal(eng.applyFrameworkRules(product({ frameworks: ['vision'] }), fw(['vision'])).partition_table, '8mb-camera')
  assert.equal(eng.applyFrameworkRules(product({ frameworks: ['vision'], partition_table: '16mb' }), fw(['vision'])).partition_table, '16mb')
})

const facts = {
  dir: '/x', flashBytes: null, flashSymbol: null, keys: new Set(),
  devices: [
    { name: 'camera', type: 'camera', peripherals: ['i2c_master', 'ldo_cam'] },
    { name: 'audio_adc', type: 'audio_codec', peripherals: ['i2s_in', 'i2c_master'] },
    { name: 'lcd_touch', type: 'lcd_touch', peripherals: ['i2c_master'] },
    { name: 'display_lcd', type: 'display_lcd', peripherals: ['dsi'] },
    { name: 'boot_button', type: 'button', peripherals: ['gpio_boot'] },
  ],
}
const rendered = (block, cfg = {}) => ({ block, prefix: '', cfg, slots: {} })

test('the board manager skips a driven device, what shares its bus, and the buses left unused', () => {
  const skips = eng.boardDeviceSkips([rendered({ id: 'frameworks/vision', drives_board_devices: ['camera'] })], [], facts)
  assert.deepEqual(skips.devices.sort(), ['audio_adc', 'camera', 'lcd_touch'])
  assert.deepEqual(skips.peripherals.sort(), ['i2c_master', 'i2s_in', 'ldo_cam'])
})

test('a device the product binds by name keeps itself and its bus', () => {
  const vision = rendered({ id: 'frameworks/vision', drives_board_devices: ['camera'] })
  const touch = rendered({ id: 'drivers/board_x', bmgr: { init: 'board_manager', device_param: 'device' } }, { device: 'lcd_touch' })
  const skips = eng.boardDeviceSkips([vision], [touch], facts)
  assert.ok(!skips.devices.includes('lcd_touch'))
  assert.ok(!skips.peripherals.includes('i2c_master'))
})

test('no framework driving a board device leaves the board untouched', () => {
  assert.deepEqual(eng.boardDeviceSkips([rendered({ id: 'frameworks/rainmaker' })], [], facts), { devices: [], peripherals: [] })
})

test('a framework later in the Wi-Fi owner list rides an earlier one: after it, with its borrow keys', () => {
  const blocks = new Map([
    ['rainmaker', RAINMAKER],
    ['mqtt', { id: 'frameworks/mqtt', kind: 'framework' }],
    ['aws_iot', { id: 'frameworks/aws_iot', kind: 'framework' }],
    ['webui', { id: 'frameworks/webui', kind: 'framework', network: { borrow_sdkconfig: { CONFIG_FX_NETWORK_EXTERNAL: 'y' } } }],
  ])
  const out = eng.applyFrameworkRules(product({ frameworks: ['webui', 'mqtt'] }), blocks)
  assert.deepEqual(out.frameworks, ['mqtt', 'webui'])
  assert.equal(out.derived_sdkconfig.CONFIG_FX_NETWORK_EXTERNAL, 'y')
  assert.deepEqual(eng.networkLenders('webui', ['aws_iot', 'webui']), ['aws_iot'])
  assert.deepEqual(eng.networkLenders('aws_iot', ['mqtt', 'aws_iot']), ['mqtt'])   // aws_iot defers to a codegen owner
  assert.deepEqual(eng.networkLenders('mqtt', ['mqtt']), [])                       // alone it owns
  assert.deepEqual(eng.networkLenders('espnow', ['espnow', 'matter']), [])         // not in the chain
  assert.equal(eng.applyFrameworkRules(product({ frameworks: ['webui'] }), blocks).derived_sdkconfig, undefined)
  // Only a framework that declares network: rides another's: aws_iot declares
  // none here, so the product's order stands.
  assert.deepEqual(eng.applyFrameworkRules(product({ frameworks: ['aws_iot', 'mqtt'] }), blocks).frameworks, ['aws_iot', 'mqtt'])
})

test('a derived_sdkconfig the product wrote itself is dropped', () => {
  const given = product({ frameworks: ['rainmaker'], derived_sdkconfig: { CONFIG_FX_X: 'y' } })
  assert.equal(eng.applyFrameworkRules(given, fw(['rainmaker'])).derived_sdkconfig, undefined)
})
