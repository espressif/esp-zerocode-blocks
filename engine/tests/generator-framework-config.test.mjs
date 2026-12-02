#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * A framework's per-chip and per-board config, through generate() as a board
 * product meets it:
 *   - the sidecars land in order (block maps < chip < board or boardless <
 *     product), a line naming a product key or a board-owned key is dropped,
 *     and the product's own keys come last;
 *   - a board with no profile is derived from its definition: the framework's
 *     component links the board manager, the amend skips only the device it
 *     drives (its bus stays up), and an over_board key yields to the product's.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate, AMEND_DIR } = await import(join(ROOT, 'engine/dist/index.js'))

const APP_MAIN = `#include "app_driver.h"
{{main_includes}}

extern "C" void app_main(void)
{
{{board_init}}
    ESP_ERROR_CHECK(app_driver_init());
{{main_init}}
}
`

const FX = `id: frameworks/fx
kind: framework
description: a framework that drives the board's camera
chips: [esp32c6]
radio: false
sdkconfig:
  CONFIG_FX_FROM_MAP: "y"
drives_board_devices: [camera]
board_choice_prefixes: [CONFIG_FX_*_MODE_]
board_device_sdkconfig:
  camera:
    dvp:
      CONFIG_FX_XCLK: "{{config.dvp_config.xclk_io}}"
      CONFIG_FX_SCL: "{{peripheral.i2c.config.pins.scl}}"
`

function scaffold(t, { profile = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zc-fwcfg-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), APP_MAIN)
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'partitions.csv'), 'factory, app, factory, 0x10000, 0x100000,\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')

  const templates = join(root, 'templates')
  const fx = join(templates, 'code_blocks/frameworks/fx')
  mkdirSync(join(fx, 'components/app_fx'), { recursive: true })
  writeFileSync(join(fx, 'block.yml'), FX)
  writeFileSync(join(fx, 'components/app_fx/CMakeLists.txt'), 'idf_component_register(SRCS "app_fx.c")\n')
  writeFileSync(join(fx, 'sdkconfig.defaults.esp32c6'), 'CONFIG_FX_CHIP=y\nCONFIG_FX_PRODUCT_WINS=chip\nCONFIG_FX_BOARD_OWNS=chip\nCONFIG_FX_LENS_MODE_WIDE=y\n')
  writeFileSync(join(fx, 'sdkconfig.defaults.boardless.esp32c6'), 'CONFIG_FX_BOARDLESS=y\n')
  writeFileSync(join(fx, 'sdkconfig.over_board.esp32c6'), 'CONFIG_FX_OVER=y\nCONFIG_FX_PRODUCT_WINS=over\nCONFIG_FX_CAM_MODE_A=y\n')
  if (profile) writeFileSync(join(fx, 'sdkconfig.defaults.board.fx_board'), 'CONFIG_FX_PROFILE=y\n')
  mkdirSync(join(templates, 'code_blocks/drivers/fx_plain'), { recursive: true })
  writeFileSync(join(templates, 'code_blocks/drivers/fx_plain/block.yml'), 'id: drivers/fx_plain\nkind: driver\ndescription: plain\n')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })

  const board = join(root, 'boards', 'fx_pack', 'fx_board')
  mkdirSync(board, { recursive: true })
  writeFileSync(join(board, 'board_info.yaml'), 'board: fx_board\nchip: esp32c6\n')
  writeFileSync(join(board, 'sdkconfig.defaults.board'), 'CONFIG_FX_BOARD_OWNS=board\nCONFIG_FX_LENS_MODE_TELE=y\n')
  writeFileSync(join(board, 'board_devices.yaml'), `devices:
  - name: camera
    type: camera
    sub_type: dvp
    config:
      dvp_config:
        xclk_io: 40
    peripherals:
      - i2c_name: i2c_master
`)
  writeFileSync(join(board, 'board_peripherals.yaml'), `peripherals:
  - name: i2c_master
    type: i2c
    role: master
    config:
      port: 0
      pins: { sda: 17, scl: 18 }
`)
  return {
    paths: { templatesDir: templates, baseFirmwareDir: base, boardsDir: join(root, 'boards') },
    outDir: join(root, 'out'),
  }
}

const product = {
  id: 'fx-product', name: 'fx', description: 'fx', frameworks: ['fx'],
  instances: [{ block: 'drivers/fx_plain', prefix: 'P', cfg: {} }],
  extra_sdkconfig: { CONFIG_FX_PRODUCT_WINS: 'product', CONFIG_FX_CAM_MODE_B: 'y' },
}
const BOARD = { schema: 'zc-board/1', selected: 'fx-devkit', chip: 'esp32c6', bmgr: { board: 'fx_board', resolved_from: 'exact' } }

const order = (text, marks) => marks.map((m) => {
  const i = text.indexOf(m)
  assert.ok(i >= 0, `missing: ${m}\n${text}`)
  return i
})

test('without a board: block maps, then the chip and boardless sidecars, then the product last', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product, board: null, chip: 'esp32c6', outDir })
  const s = readFileSync(join(outDir, 'sdkconfig.defaults'), 'utf-8')
  const at = order(s, ['# Block and framework contributions', '# Framework: frameworks/fx (sdkconfig.defaults.esp32c6)',
    '# Framework: frameworks/fx (sdkconfig.defaults.boardless.esp32c6)', '# Product: sdkconfig_fragments, then extra_sdkconfig'])
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'sections in order')
  assert.match(s, /CONFIG_FX_FROM_MAP=y/)
  assert.doesNotMatch(s, /CONFIG_FX_PRODUCT_WINS=chip/, 'a sidecar line naming a product key is dropped')
  assert.ok(s.trimEnd().endsWith('CONFIG_FX_PRODUCT_WINS=product\nCONFIG_FX_CAM_MODE_B=y'), 'the product lines are last')
  assert.doesNotMatch(s, /CONFIG_FX_OVER/, 'over_board is for board products only')
})

test('on a board with a profile: the profile follows the chip sidecar, and a board-owned key is the board\'s', async (t) => {
  const { paths, outDir } = scaffold(t, { profile: true })
  await generate(paths, { product, board: BOARD, chip: 'esp32c6', outDir })
  const s = readFileSync(join(outDir, 'sdkconfig.defaults'), 'utf-8')
  const at = order(s, ['(sdkconfig.defaults.esp32c6)', '(sdkconfig.defaults.board.fx_board)', '# Product:'])
  assert.deepEqual([...at].sort((a, b) => a - b), at)
  assert.doesNotMatch(s, /boardless/)
  assert.doesNotMatch(s, /CONFIG_FX_BOARD_OWNS=chip/, 'the board decides its own key')
  assert.doesNotMatch(s, /derived from board/)
})

test('on a board with no profile: derived keys, the board manager linked, only the device skipped, over_board yields to the product', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product, board: BOARD, chip: 'esp32c6', outDir })
  const s = readFileSync(join(outDir, 'sdkconfig.defaults'), 'utf-8')
  assert.match(s, /# Framework: frameworks\/fx \(derived from board fx_board\)\nCONFIG_FX_XCLK=40\nCONFIG_FX_SCL=18\n/)
  assert.match(readFileSync(join(outDir, 'components/app_fx/CMakeLists.txt'), 'utf-8'), /espressif__esp_board_manager/)
  const parts = readFileSync(join(outDir, AMEND_DIR, 'zerocode_parts.yaml'), 'utf-8')
  assert.match(parts, /name: camera\n\s+gen_skip: true/)
  assert.doesNotMatch(parts, /name: i2c_master/, 'the shared bus stays the board manager\'s')
  const over = readFileSync(join(outDir, AMEND_DIR, 'sdkconfig.defaults.board'), 'utf-8')
  assert.match(over, /CONFIG_FX_OVER=y/)
  assert.doesNotMatch(over, /CONFIG_FX_PRODUCT_WINS/, 'a product key is the product\'s, not over_board\'s')
  // The product picks another member of a choice the block declares: the whole choice is the product's.
  assert.doesNotMatch(over, /CONFIG_FX_CAM_MODE_A/, 'over_board yields a choice the product picked')
  // The board picks a member of a declared choice family: the framework's other member is dropped.
  assert.doesNotMatch(s, /CONFIG_FX_LENS_MODE_WIDE/, 'the board decides a declared choice family')
})

test('on a board with no camera: a wired camera block stands in for it, and its sdkconfig names its own cfg', async (t) => {
  const { paths, outDir } = scaffold(t)
  const mod = join(paths.boardsDir, 'fx_pack', 'fx_module')
  mkdirSync(mod, { recursive: true })
  writeFileSync(join(mod, 'board_info.yaml'), 'board: fx_module\nchip: esp32c6\n')
  writeFileSync(join(mod, 'board_devices.yaml'), 'devices: []\n')
  writeFileSync(join(mod, 'board_peripherals.yaml'), 'peripherals: []\n')
  const wired = join(paths.templatesDir, 'code_blocks/drivers/fx_wired')
  mkdirSync(wired, { recursive: true })
  writeFileSync(join(wired, 'block.yml'), `id: drivers/fx_wired
kind: driver
description: a camera the product wires
sdkconfig:
  'CONFIG_FX_SENSOR_{{cfg.sensor}}': 'y'
  '{{#if cfg.mode}}CONFIG_FX_LENS_MODE_{{cfg.mode}}{{/if}}': 'y'
bmgr:
  init: board_manager
  peripherals:
    - shared_key: 'i2c-{{cfg.port}}'
      name: 'i2c_zc_{{cfg.port}}'
      type: i2c
      role: master
      config: { port: '{{cfg.port}}', pins: { sda: '{{cfg.sda}}', scl: '{{cfg.scl}}' } }
  devices:
    - name: camera
      type: camera
      sub_type: dvp
      config: { dvp_config: { xclk_io: '{{cfg.xclk}}' } }
      peripherals: [{ i2c_name: 'i2c_zc_{{cfg.port}}' }]
params:
  sensor: { type: string, required: true }
  mode: { type: string, default: '', enum_by: { param: sensor, values: { OV2640: [TELE] } } }
  port: { type: int, default: 0 }
  sda: { type: int, required: true }
  scl: { type: int, required: true }
  xclk: { type: int, required: true }
`)
  const wiredProduct = { ...product, instances: [...product.instances,
    { block: 'drivers/fx_wired', prefix: 'W', cfg: { sensor: 'OV2640', sda: 4, scl: 5, xclk: 15 } }] }
  const MODULE = { ...BOARD, selected: 'fx_module', bmgr: { board: 'fx_module', resolved_from: 'fallback' } }
  await generate(paths, { product: wiredProduct, board: MODULE, chip: 'esp32c6', outDir })
  const s = readFileSync(join(outDir, 'sdkconfig.defaults'), 'utf-8')
  assert.match(s, /CONFIG_FX_SENSOR_OV2640=y/)
  assert.match(s, /# Framework: frameworks\/fx \(derived from board fx_module\)\nCONFIG_FX_XCLK=15\nCONFIG_FX_SCL=5\n/)
  const parts = readFileSync(join(outDir, AMEND_DIR, 'zerocode_parts.yaml'), 'utf-8')
  assert.match(parts, /name: i2c_zc_0/, 'the bus is the board manager\'s')
  assert.doesNotMatch(parts, /type: camera/, 'the camera is the framework\'s')
  // No mode: no key at all (the conditional renders empty), the framework's default stands.
  assert.doesNotMatch(s, /^=|\n=/)
  assert.match(s, /CONFIG_FX_LENS_MODE_WIDE=y/)
  // A mode the block names beats the framework sidecar's default for that choice.
  const withMode = { ...wiredProduct, instances: wiredProduct.instances.map((i) =>
    i.block === 'drivers/fx_wired' ? { ...i, cfg: { ...i.cfg, mode: 'TELE' } } : i) }
  await generate(paths, { product: withMode, board: MODULE, chip: 'esp32c6', outDir: `${outDir}-mode` })
  const m = readFileSync(join(`${outDir}-mode`, 'sdkconfig.defaults'), 'utf-8')
  assert.match(m, /CONFIG_FX_LENS_MODE_TELE=y/)
  assert.doesNotMatch(m, /CONFIG_FX_LENS_MODE_WIDE/)
  // A mode the sensor has not got is refused, naming what it has.
  const badMode = { ...withMode, instances: withMode.instances.map((i) =>
    i.block === 'drivers/fx_wired' ? { ...i, cfg: { ...i.cfg, sensor: 'GC0308' } } : i) }
  await assert.rejects(generate(paths, { product: badMode, board: MODULE, chip: 'esp32c6', outDir: `${outDir}-bad` }),
    /cfg\.mode='TELE' is not one of sensor GC0308's: it offers none/)
  // Without the wired block the module board has no camera to derive from.
  await assert.rejects(generate(paths, { product, board: MODULE, chip: 'esp32c6', outDir: `${outDir}-2` }),
    /declares no camera device/)
})
