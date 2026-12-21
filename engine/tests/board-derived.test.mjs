// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A framework with no profile for a board derives its settings from what the
// board definition states (board_device_sdkconfig), and the board manager then
// leaves it only the device — the bus stays shared. A device a framework drives
// through its own BSP takes everything sharing its peripherals with it, and
// never strands a device that depends on one it skipped.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const VISION = {
  id: 'frameworks/vision', kind: 'framework', drives_board_devices: ['camera'],
  board_device_sdkconfig: {
    camera: {
      dvp: {
        CONFIG_BSP_SELECT_ESP_BSP_DEVKIT: 'y',
        CONFIG_SCL: '{{peripheral.i2c.config.pins.scl}}',
        CONFIG_PORT: '{{peripheral.i2c.config.port ?? 0}}',
        CONFIG_FREQ: '{{peripheral.i2c.frequency ?? 100000}}',
        CONFIG_XCLK: '{{config.dvp_config.xclk_io ?? -1}}',
        CONFIG_D7: '{{config.dvp_config.data_io.data_io_7}}',
        CONFIG_RESET: '{{config.dvp_config.reset_io ?? -1}}',
        CONFIG_LITERAL_ON: true,
        CONFIG_BUS: '"{{peripheral.i2c.name}}"',
      },
    },
  },
}

const facts = (devices, peripherals) => ({ dir: '/x', flashBytes: null, flashSymbol: null, keys: new Set(), devices, peripherals })
const dvpCamera = {
  name: 'camera', type: 'camera', subType: 'dvp', peripherals: ['i2c_master'],
  peripheralRefs: [{ i2c_name: 'i2c_master', frequency: 400000 }],
  config: { dvp_config: { xclk_io: 40, data_io: { data_io_7: 39 } } },
}
const I2C = { name: 'i2c_master', type: 'i2c', role: 'master', config: { port: 1, pins: { sda: 17, scl: 18 } } }

test('a board with no profile gets its camera from the board definition', () => {
  const keys = Object.fromEntries(eng.boardDerivedSdkconfig(VISION, 'kv2', facts([dvpCamera], [I2C])))
  assert.deepEqual(keys, {
    CONFIG_BSP_SELECT_ESP_BSP_DEVKIT: 'y', CONFIG_SCL: '18', CONFIG_PORT: '1', CONFIG_FREQ: '400000',
    CONFIG_XCLK: '40', CONFIG_D7: '39', CONFIG_BUS: '"i2c_master"', CONFIG_RESET: '-1', CONFIG_LITERAL_ON: 'y',
  })
})

test('a required path the board does not state is refused, naming it', () => {
  const noD7 = { ...dvpCamera, config: { dvp_config: { xclk_io: 40, data_io: {} } } }
  assert.throws(() => eng.boardDerivedSdkconfig(VISION, 'kv2', facts([noD7], [I2C])),
    /board 'kv2''s camera 'camera' states no config\.dvp_config\.data_io\.data_io_7 \(for CONFIG_D7\)/)
})

test('a board without the device, or on a bus the framework cannot map, is refused by name', () => {
  assert.throws(() => eng.boardDerivedSdkconfig(VISION, 'kv2', facts([], [I2C])), /board 'kv2' declares no camera device/)
  assert.throws(() => eng.boardDerivedSdkconfig(VISION, 'kv2', facts([{ ...dvpCamera, subType: 'csi' }], [I2C])),
    /has a camera on 'csi', which frameworks\/vision cannot derive \(it maps dvp\)/)
  assert.deepEqual(eng.boardDerivedSdkconfig({ id: 'frameworks/x', kind: 'framework' }, 'kv2', facts([], [])), [])
})

const board = facts([
  { name: 'camera', type: 'camera', peripherals: ['i2c_master', 'ldo_cam'] },
  { name: 'audio_dac', type: 'audio_codec', peripherals: ['i2c_master', 'i2s_out'] },
  { name: 'gpio_expander', type: 'gpio_expander', peripherals: ['i2c_master'] },
  { name: 'display_lcd', type: 'display_lcd', peripherals: ['ldo_cam', 'spi_display'], dependsOn: ['gpio_expander'] },
  { name: 'boot_button', type: 'button', peripherals: ['gpio_boot'] },
], [
  { name: 'i2c_master', type: 'i2c' }, { name: 'ldo_cam', type: 'ldo' }, { name: 'i2s_out', type: 'i2s' },
  { name: 'spi_display', type: 'spi' }, { name: 'gpio_boot', type: 'gpio' },
])
const rendered = (block) => ({ block, prefix: '', cfg: {}, slots: {} })

test('a framework sharing the board bus leaves the board everything but the device', () => {
  const skips = eng.boardDeviceSkips([rendered(VISION)], [], board, new Set(['frameworks/vision']))
  assert.deepEqual(skips.devices, ['camera'])
  assert.deepEqual(skips.peripherals, [])
})

test('a framework sharing the board bus keeps it up even when the device is its only user', () => {
  const alone = { ...board, devices: [{ name: 'camera', type: 'camera', peripherals: ['i2c_master', 'ldo_cam'] }] }
  const skips = eng.boardDeviceSkips([rendered(VISION)], [], alone, new Set(['frameworks/vision']))
  assert.deepEqual(skips.devices, ['camera'])
  assert.deepEqual(skips.peripherals, [], 'the shared bus and rail stay the board manager\'s')
  // Through a BSP the same lone bus is freed: the BSP brings it up itself.
  assert.deepEqual(eng.boardDeviceSkips([rendered(VISION)], [], alone).peripherals.sort(), ['i2c_master', 'ldo_cam'])
})

test('a framework owning the device through its BSP takes what shares any of its peripherals, and their dependants', () => {
  const skips = eng.boardDeviceSkips([rendered(VISION)], [], board)
  // display_lcd shares the camera's LDO, which the BSP powers itself; the
  // IO expander sits on the camera's I2C.
  assert.deepEqual(skips.devices.sort(), ['audio_dac', 'camera', 'display_lcd', 'gpio_expander'])
  // A device sharing nothing, but depending on one that was skipped, goes too.
  const viaExpander = facts([
    ...board.devices.filter((d) => d.name !== 'display_lcd'),
    { name: 'display_lcd', type: 'display_lcd', peripherals: ['spi_display'], dependsOn: ['gpio_expander'] },
  ], board.peripherals)
  assert.ok(eng.boardDeviceSkips([rendered(VISION)], [], viaExpander).devices.includes('display_lcd'))
  const noExpander = facts(viaExpander.devices.map((d) => d.name === 'display_lcd' ? { ...d, dependsOn: [] } : d), board.peripherals)
  assert.ok(!eng.boardDeviceSkips([rendered(VISION)], [], noExpander).devices.includes('display_lcd'))
})

test('what a product needs from the board and a BSP took away is refused, naming why', () => {
  const display = { frameworks: ['vision', 'display'], instances: [] }
  const skipped = (sharing) => eng.boardDeviceSkips([rendered(VISION)], [], board, sharing).devices
  // The BSP powers the camera's LDO, so the panel on it cannot come up.
  const DISPLAY = { id: 'frameworks/display', kind: 'framework', needs_board_devices: ['display_lcd'] }
  const m = eng.boardSkipConflicts(display, [], board, skipped(new Set()), new Set(), [rendered(VISION), rendered(DISPLAY)])
  assert.equal(m.length, 1)
  assert.match(m[0], /frameworks\/display needs the board's display_lcd 'display_lcd', which the board manager cannot bring up: it shares ldo_cam with the camera, which frameworks\/vision brings up through its BSP/)
  // No framework is named in the engine: without the declaration there is nothing to refuse.
  assert.deepEqual(eng.boardSkipConflicts(display, [], board, skipped(new Set()), new Set(), [rendered(VISION), rendered({ ...DISPLAY, needs_board_devices: undefined })]), [])
  // Sharing through the board manager takes only the camera: nothing to refuse.
  const shared = new Set(['frameworks/vision'])
  assert.deepEqual(eng.boardSkipConflicts(display, [], board, skipped(shared), shared, [rendered(VISION), rendered(DISPLAY)]), [])
  // A block binding a device on the camera's bus fights the BSP for it.
  const codec = { block: { id: 'drivers/fx_codec', bmgr: { init: 'board_manager', provided_by: 'audio_codec', device_param: 'device' } }, prefix: 'SPK', cfg: { device: 'audio_dac' }, slots: {} }
  const bound = eng.boardDeviceSkips([rendered(VISION)], [codec], board).devices
  const c = eng.boardSkipConflicts({ frameworks: ['vision'] }, [codec], board, bound, new Set(), [rendered(VISION)])
  assert.match(c.join('\n'), /drivers\/fx_codec \(prefix=SPK\) drives the board's 'audio_dac' on i2c_master, which frameworks\/vision also opens for its camera through its BSP/)
})

test('the validator refuses a board with none of the device a framework configures from it', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'zc-boards-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const board = (name, devices) => {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'board_info.yaml'), `board: ${name}\nchip: esp32s3\n`)
    writeFileSync(join(dir, 'board_peripherals.yaml'), 'peripherals: []\n')
    writeFileSync(join(dir, 'board_devices.yaml'), devices)
  }
  board('fx_module', 'devices: []\n')
  board('fx_cam', 'devices:\n  - name: camera\n    type: camera\n    sub_type: dvp\n')
  const blocks = new Map([['frameworks/vision', VISION], ['drivers/x', { id: 'drivers/x', kind: 'driver', description: 'x' }]])
  const product = { id: 'p', name: 'p', description: 'p', frameworks: ['vision'], instances: [{ block: 'drivers/x', prefix: 'X', cfg: {} }] }
  const on = (name) => eng.validateProduct(product, blocks, {
    boardsDir: root,
    board: { schema: 'zc-board/1', selected: name, chip: 'esp32s3', bmgr: { board: name, resolved_from: 'exact' } },
  }).errors.map((e) => e.message)
  assert.match(on('fx_module').join('\n'), /frameworks\/vision needs the board's camera, and board 'fx_module' declares none/)
  assert.ok(!on('fx_cam').some((m) => /declares none/.test(m)))
  // A framework with a profile for the board needs nothing from its definition
  // (listAllBlocks records the profiles as board_profiles).
  blocks.set('frameworks/vision', { ...VISION, board_profiles: ['fx_module'] })
  assert.ok(!on('fx_module').some((m) => /declares none/.test(m)))
})

test('listAllBlocks records a framework\'s board profiles', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'zc-profiles-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fw = join(root, 'code_blocks/frameworks/fx')
  mkdirSync(fw, { recursive: true })
  writeFileSync(join(fw, 'block.yml'), 'id: frameworks/fx\nkind: framework\ndescription: fx\n')
  writeFileSync(join(fw, 'sdkconfig.defaults.board.b_two'), '')
  writeFileSync(join(fw, 'sdkconfig.defaults.board.a_one'), '')
  writeFileSync(join(fw, 'sdkconfig.defaults.esp32s3'), '')
  const all = await eng.listAllBlocks({ templatesDir: root })
  assert.deepEqual(all.find((b) => b.id === 'frameworks/fx').block.board_profiles, ['a_one', 'b_two'])
})

// A camera the PRODUCT wires (drivers/camera_mipi_csi on a custom board) is read
// as if the board declared it, and its device stays out of the amend.
const WIRED_CSI = {
  id: 'drivers/camera_mipi_csi', kind: 'driver', description: 'w',
  bmgr: {
    init: 'board_manager',
    peripherals: [{ shared_key: 'i2c-{{cfg.i2c_port}}', name: 'i2c_zc_{{cfg.i2c_port}}', type: 'i2c', role: 'master',
      config: { port: '{{cfg.i2c_port}}', pins: { sda: '{{cfg.sda}}', scl: '{{cfg.scl}}' } } }],
    devices: [{ name: 'camera', type: 'camera', sub_type: 'csi',
      config: { csi_config: { reset_io: '{{cfg.reset}}', xclk_config: { xclk_pin: '{{cfg.xclk}}' } } },
      peripherals: [{ i2c_name: 'i2c_zc_{{cfg.i2c_port}}', frequency: 100000 }] }],
  },
}
const VISION_CSI = {
  id: 'frameworks/vision', kind: 'framework', drives_board_devices: ['camera'],
  board_device_sdkconfig: { camera: { csi: {
    CONFIG_SDA: '{{peripheral.i2c.config.pins.sda}}', CONFIG_XCLK: '{{config.csi_config.xclk_config.xclk_pin ?? -1}}',
    CONFIG_RESET: '{{config.csi_config.reset_io ?? -1}}', CONFIG_BUS: '"{{peripheral.i2c.name}}"',
  } } },
}
const wiredInst = { block: WIRED_CSI, prefix: 'W', cfg: { i2c_port: 0, sda: 7, scl: 8, reset: 10, xclk: 9 }, slots: {} }

test('a wired camera is read as the board\'s own, and the framework derives from it', () => {
  const w = eng.wiredBoardDevices([wiredInst], [rendered(VISION_CSI)])
  assert.deepEqual(w.devices.map((d) => [d.name, d.type, d.subType]), [['camera', 'camera', 'csi']])
  assert.deepEqual(w.from, ['drivers/camera_mipi_csi (prefix=W)'])
  const merged = facts(w.devices, w.peripherals)
  assert.deepEqual(Object.fromEntries(eng.boardDerivedSdkconfig(VISION_CSI, 'esp32p4_module', merged)),
    { CONFIG_SDA: '7', CONFIG_XCLK: '9', CONFIG_RESET: '10', CONFIG_BUS: '"i2c_zc_0"' })
  // Nothing a framework drives → nothing wired.
  assert.deepEqual(eng.wiredBoardDevices([wiredInst], []).devices, [])
})

test('a wired camera\'s bus reaches the amend and the camera itself does not', () => {
  const product = { id: 'p', instances: [] }
  const amend = eng.buildBoardAmend(product, [wiredInst], 'esp32p4_module', null,
    { devices: [], peripherals: [] }, [], new Set(['camera']))
  assert.match(amend.fragment, /name: i2c_zc_0/)
  assert.doesNotMatch(amend.fragment, /type: camera/)
  // Without the framework driving it, it is an ordinary wired part.
  assert.match(eng.buildBoardAmend(product, [wiredInst], 'esp32p4_module').fragment, /type: camera/)
})

test('a wired camera needs a board, one per product, and none where the board has one', () => {
  const w = eng.wiredBoardDevices([wiredInst, { ...wiredInst, prefix: 'W2' }], [rendered(VISION_CSI)])
  assert.match(eng.wiredDeviceConflicts(w, 'esp32p4_module', []).join('\n'),
    /drivers\/camera_mipi_csi \(prefix=W\) and drivers\/camera_mipi_csi \(prefix=W2\) both wire a camera/)
  const one = eng.wiredBoardDevices([wiredInst], [rendered(VISION_CSI)])
  assert.deepEqual(eng.wiredDeviceConflicts(one, 'esp32p4_module', []), [])
  assert.match(eng.wiredDeviceConflicts(one, null, null).join(), /names no board/)
  assert.match(eng.wiredDeviceConflicts(one, 'esp32_p4_eye', [{ name: 'camera', type: 'camera' }]).join(),
    /board 'esp32_p4_eye' already has one \('camera'\)/)
})

test('the validator takes a wired camera for the board\'s, and refuses it beside the board\'s own', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'zc-boards-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [name, devices] of [['fx_module', 'devices: []\n'], ['fx_cam', 'devices:\n  - name: camera\n    type: camera\n    sub_type: csi\n']]) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'board_info.yaml'), `board: ${name}\nchip: esp32p4\n`)
    writeFileSync(join(dir, 'board_peripherals.yaml'), 'peripherals: []\n')
    writeFileSync(join(dir, 'board_devices.yaml'), devices)
  }
  const blocks = new Map([['frameworks/vision', VISION_CSI], ['drivers/camera_mipi_csi', WIRED_CSI]])
  blocks.set('drivers/x', { id: 'drivers/x', kind: 'driver', description: 'x' })
  const X = { block: 'drivers/x', prefix: 'X', cfg: {} }
  const product = (instances) => ({ id: 'p', name: 'p', description: 'p', frameworks: ['vision'], instances })
  const wiredCfg = { block: 'drivers/camera_mipi_csi', prefix: 'W', cfg: { i2c_port: 0, sda: 7, scl: 8, reset: 10, xclk: 9 } }
  const on = (name, instances) => eng.validateProduct(product(instances), blocks, {
    boardsDir: root,
    board: { schema: 'zc-board/1', selected: name, chip: 'esp32p4', bmgr: { board: name, resolved_from: 'exact' } },
  }).errors.map((e) => e.message).join('\n')
  assert.match(on('fx_module', [X]), /declares none — choose a board with a camera, or wire one with drivers\/camera_mipi_csi/)
  assert.doesNotMatch(on('fx_module', [X, wiredCfg]), /declares none|wire/)
  assert.match(on('fx_cam', [X, wiredCfg]), /drivers\/camera_mipi_csi \(prefix=W\) wires a camera, and board 'fx_cam' already has one/)
  // A wired block for another chip is dropped at generation: refused, and never offered.
  blocks.set('drivers/camera_mipi_csi', { ...WIRED_CSI, target: 'esp32s3' })
  const wrong = on('fx_module', [X, wiredCfg])
  assert.match(wrong, /drivers\/camera_mipi_csi \(prefix=W\) wires a camera on esp32s3, and this product is esp32p4/)
  assert.match(wrong, /declares none — choose a board with a camera$/m)
})

test('enum_by: a value the sibling param does not offer is named, an empty one is the default', () => {
  const block = { id: 'd', kind: 'driver', description: 'd', params: {
    sensor: { type: 'string', default: 'A' },
    mode: { type: 'string', default: '', enum_by: { param: 'sensor', values: { A: ['M1', 'M2'], B: ['M3'] } } },
  } }
  assert.deepEqual(eng.enumByMisses(block, { mode: 'M1' }), [])
  assert.deepEqual(eng.enumByMisses(block, { mode: '' }), [])
  assert.deepEqual(eng.enumByMisses(block, { sensor: 'B', mode: 'M3' }), [])
  assert.deepEqual(eng.enumByMisses(block, { sensor: 'B', mode: 'M1' }), ["cfg.mode='M1' is not one of sensor B's: [M3]"])
})
