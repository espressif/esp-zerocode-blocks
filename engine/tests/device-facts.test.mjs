#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * `bmgr.device_facts`: a board-device adapter copies facts out of the bound
 * device's `config:` (a mount point, a vfs limit) into its cfg at generation,
 * so the product carries the board's value as a constant. And the product-side
 * shape check on `extra_sdkconfig`, whose YAML-list mistake used to render a
 * line Kconfig silently ignored.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate, validateProduct } = await import(join(ROOT, 'engine/dist/index.js'))

const SD_DEVICES = [
  'devices:',
  '  - name: fs_sdcard',
  '    type: fs_fat',
  '    config:',
  '      mount_point: "/card"',
  '      vfs_config:',
  '        max_files: 9',
  '',
].join('\n')

function scaffold(t, devices = SD_DEVICES) {
  const root = mkdtempSync(join(tmpdir(), 'zc-facts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nextern "C" void app_main(void)\n{\n{{board_init}}\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'partitions.csv'), 'factory, app, factory, 0x10000, 0x100000,\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')

  const templates = join(root, 'templates')
  const id = 'drivers/demo_sd'
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  mkdirSync(join(templates, 'code_blocks', id), { recursive: true })
  writeFileSync(join(templates, 'code_blocks', id, 'block.yml'), JSON.stringify({
    id, kind: 'driver', description: 'the board SD card',
    params: {
      device: { type: 'string', required: true },
      mount_point: { type: 'string', default: '/sdcard', pattern: '^/[A-Za-z0-9_./-]*$' },
      max_files: { type: 'int', default: 5 },
    },
    bmgr: {
      init: 'board_manager', provided_by: 'fs_fat', device_param: 'device',
      device_facts: { mount_point: 'mount_point', max_files: 'vfs_config.max_files' },
    },
    slots: { config_defines: '#define {{prefix}}_MP "{{cfg.mount_point}}"\n#define {{prefix}}_MF {{cfg.max_files}}' },
  }, null, 2))

  const boards = join(root, 'boards')
  const boardDir = join(boards, 'pack', 'demo_board')
  mkdirSync(boardDir, { recursive: true })
  writeFileSync(join(boardDir, 'board_info.yaml'), 'board: demo_board\nchip: esp32s3\n')
  writeFileSync(join(boardDir, 'board_devices.yaml'), devices)
  return { paths: { templatesDir: templates, baseFirmwareDir: base, boardsDir: boards }, outDir: join(root, 'out') }
}

const board = { schema: 'zc-board/1', selected: 'demo', chip: 'esp32s3', bmgr: { board: 'demo_board', resolved_from: 'exact' } }
const product = (cfg) => ({
  id: 'demo', name: 'demo', description: 'demo', frameworks: [],
  instances: [{ block: 'drivers/demo_sd', prefix: 'SD', cfg: { device: 'fs_sdcard', ...cfg } }],
})
const appConfig = (outDir) =>
  readFileSync(join(outDir, 'components/app_config/include/app_config.h'), 'utf-8')

test('device_facts copies the bound device config into cfg, nested keys included', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product: product({}), board, chip: 'esp32s3', outDir })
  const h = appConfig(outDir)
  assert.match(h, /#define SD_MP "\/card"/)
  assert.match(h, /#define SD_MF 9/)
})

test('a value the product sets itself beats the board fact', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product: product({ mount_point: '/mine' }), board, chip: 'esp32s3', outDir })
  assert.match(appConfig(outDir), /#define SD_MP "\/mine"/)
})

test('a board fact outside the param\'s pattern is refused, naming the board and the key', async (t) => {
  const { paths, outDir } = scaffold(t, SD_DEVICES.replace('"/card"', '"/card\\" x"'))
  await assert.rejects(
    generate(paths, { product: product({}), board, chip: 'esp32s3', outDir }),
    /board 'demo_board' gives 'fs_sdcard' mount_point='\/card" x', which does not match cfg\.mount_point's pattern/,
  )
  // the product's own value is not the board's, and passes
  await generate(paths, { product: product({ mount_point: '/mine' }), board, chip: 'esp32s3', outDir })
})

const bare = (extra) => ({
  id: 'p', name: 'p', description: 'p', frameworks: [],
  instances: [{ block: 'drivers/x', prefix: 'X', cfg: {} }],
  extra_sdkconfig: extra,
})
const blocks = new Map([['drivers/x', { id: 'drivers/x', kind: 'driver', description: 'x' }]])
const messages = (r) => r.warnings.map(e => e.message).join('\n')
const errorsOf = (r) => r.errors.map(e => e.message).join('\n')

test('extra_sdkconfig as a YAML list is warned about, naming the map form', () => {
  const r = validateProduct(bare(['CONFIG_ESP_MAIN_TASK_STACK_SIZE=12288']), blocks)
  assert.match(messages(r), /extra_sdkconfig must be a map[\s\S]*CONFIG_ESP_MAIN_TASK_STACK_SIZE: 12288[\s\S]*got a list/)
  assert.doesNotMatch(errorsOf(r), /extra_sdkconfig/)
})

test('an extra_sdkconfig key that is not a CONFIG_ symbol is warned about', () => {
  const r = validateProduct(bare({ 'CONFIG_ESP_MAIN_TASK_STACK_SIZE=12288': 'y' }), blocks)
  assert.match(messages(r), /not a Kconfig symbol/)
  assert.doesNotMatch(errorsOf(r), /Kconfig symbol/)
})

test('a well-formed extra_sdkconfig map passes', () => {
  const r = validateProduct(bare({ CONFIG_ESP_MAIN_TASK_STACK_SIZE: 12288 }), blocks)
  assert.ok(!/extra_sdkconfig/.test(messages(r)), messages(r))
  // Kconfig symbols may carry lowercase (esp_cam_sensor's sensor modes).
  const mode = validateProduct(bare({ CONFIG_CAMERA_OV2640_DVP_YUV422_YUYV_320x240_25FPS: 'y' }), blocks)
  assert.ok(!/extra_sdkconfig/.test(messages(mode)), messages(mode))
})
