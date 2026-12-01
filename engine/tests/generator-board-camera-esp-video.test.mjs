#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * A board whose definition declares a camera pins esp_video for the ESP32-P4.
 *
 * bmgr's dev_camera pulls esp_video "^2.3.0" and the registry hands out the
 * newest; 2.4.0+ compile MIPI-CSI error-event code the platform's IDF does not
 * have (esp_video_caps.h decides by version number, and e9da155 says 6.2.0
 * while predating the API), so every Tab5 / P4 Function EV product failed its
 * first build in esp_video_device_common.c.
 *
 * What each test is really guarding:
 *
 *   - the pin is there, at 2.3.x, behind BOTH rules: the P4 target (the S31's
 *     camera boards compile today and are not this bug) and bmgr's own camera
 *     Kconfig gate (a product that gen_skips the camera gets nothing);
 *   - a board with no camera keeps its manifest as it was;
 *   - a product with NO board never gets it. The Kconfig gate names a bmgr
 *     option, and with no bmgr in the tree the component manager fails the
 *     first configure on an unknown option — which is why this lives on the
 *     board block and not in base_firmware's manifest.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate } = await import(join(ROOT, 'engine/dist/index.js'))

const APP_MAIN = `{{main_includes}}

extern "C" void app_main(void)
{
{{board_init}}
{{main_init}}
}
`

const WITH_CAMERA = [
  'devices:',
  '  - name: camera',
  '    type: camera',
  '    sub_type: csi',
  '',
].join('\n')

const NO_CAMERA = [
  'devices:',
  '  - name: status_led',
  '    type: gpio_ctrl',
  '',
].join('\n')

function scaffold(t, boardDevices) {
  const root = mkdtempSync(join(tmpdir(), 'zc-gen-cam-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), APP_MAIN)
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'partitions.csv'), 'factory, app, factory, 0x10000, 0x300000,\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')

  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  const blockDir = join(templates, 'code_blocks', 'drivers/demo_relay')
  mkdirSync(blockDir, { recursive: true })
  writeFileSync(join(blockDir, 'block.yml'), JSON.stringify({
    id: 'drivers/demo_relay',
    kind: 'driver',
    description: 'externally wired relay',
    params: { gpio: { type: 'int', required: true }, param_id: { type: 'string', default: 'APP_DRIVER_PARAM_POWER' } },
    param_refs: { param_id: 'bool' },
    slots: { config_defines: '#define {{prefix}}_RELAY_GPIO {{cfg.gpio}}' },
  }, null, 2))

  const boards = join(root, 'boards')
  const boardDir = join(boards, 'pack_one', 'demo_p4_board')
  mkdirSync(boardDir, { recursive: true })
  writeFileSync(join(boardDir, 'board_info.yaml'), 'board: demo_p4_board\nchip: esp32p4\n')
  writeFileSync(join(boardDir, 'sdkconfig.defaults.board'), 'CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y\n')
  writeFileSync(join(boardDir, 'board_devices.yaml'), boardDevices)

  return {
    paths: { templatesDir: templates, baseFirmwareDir: base, boardsDir: boards },
    outDir: join(root, 'out'),
  }
}

const product = {
  id: 'demo',
  name: 'demo',
  description: 'demo',
  frameworks: [],
  instances: [{ block: 'drivers/demo_relay', prefix: 'RELAY', cfg: { gpio: 20, param_id: 'APP_DRIVER_PARAM_POWER' } }],
}

const boardFile = {
  schema: 'zc-board/1',
  selected: 'demo-p4-devkit',
  chip: 'esp32p4',
  bmgr: { board: 'demo_p4_board', resolved_from: 'exact' },
}

const manifest = (outDir) =>
  parseYaml(readFileSync(join(outDir, 'main/idf_component.yml'), 'utf-8')).dependencies

test('a board that declares a camera pins esp_video 2.3.x for the P4, behind the camera gate', async (t) => {
  const { paths, outDir } = scaffold(t, WITH_CAMERA)
  await generate(paths, { product, board: boardFile, chip: 'esp32p4', outDir })
  const dep = manifest(outDir)['espressif/esp_video']
  assert.ok(dep, 'esp_video is pinned')
  assert.equal(dep.version, '~2.3.0')
  assert.deepEqual(dep.rules, [
    { if: 'target in [esp32p4]' },
    { if: '$CONFIG{ESP_BOARD_DEV_CAMERA_SUPPORT} == True' },
  ])
  // The board manager itself is still there: the pin rides beside it.
  assert.ok(manifest(outDir)['espressif/esp_board_manager'])
})

test('a board with no camera keeps its manifest unchanged', async (t) => {
  const { paths, outDir } = scaffold(t, NO_CAMERA)
  await generate(paths, { product, board: boardFile, chip: 'esp32p4', outDir })
  assert.equal(manifest(outDir)['espressif/esp_video'], undefined)
  assert.ok(manifest(outDir)['espressif/esp_board_manager'])
})

test('a product with no board never gets the pin — its Kconfig gate would name an unknown option', async (t) => {
  const { paths, outDir } = scaffold(t, WITH_CAMERA)
  await generate(paths, { product, board: null, chip: 'esp32p4', outDir })
  const deps = manifest(outDir) ?? {}
  assert.equal(deps['espressif/esp_video'], undefined)
  assert.equal(deps['espressif/esp_board_manager'], undefined)
})
