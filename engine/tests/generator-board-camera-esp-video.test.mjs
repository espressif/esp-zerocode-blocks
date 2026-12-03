#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * A P4 board whose definition declares a camera pins esp_video 2.3.x.
 *
 * bmgr's dev_camera pulls esp_video "^2.3.0" and the registry hands out the
 * newest; 2.4.0+ compile MIPI-CSI error-event code the platform's IDF does not
 * have (esp_video_caps.h decides by version number, and e9da155 says 6.2.0
 * while predating the API), so every Tab5 / P4 Function EV product failed its
 * first build in esp_video_device_common.c.
 *
 * What each test is really guarding:
 *
 *   - the pin is there, at 2.3.x, behind the P4 target and bmgr's own camera
 *     Kconfig gate (a product that gen_skips the camera gets nothing);
 *   - it WINS over a block that names esp_video itself. The merge keeps the
 *     first entry for a package and the board's come last, so before this a
 *     block's `~2.4.1` silently dropped the pin. Such a block needs esp_video
 *     whatever the board's camera is set to, so its pin carries no camera gate;
 *   - only a P4 tree gets it. The S31's ESP-Mosaico declares a camera too and
 *     compiles today; its vision block keeps the esp_video it names;
 *   - a board with no camera, and a product with no board, never get it. With
 *     no bmgr the camera gate names an unknown Kconfig option, and the
 *     component manager fails the first configure.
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

const CAMERA_GATE = { if: '$CONFIG{ESP_BOARD_DEV_CAMERA_SUPPORT} == True' }
const P4_TARGET = { if: 'target in [esp32p4]' }

function scaffold(t, boardDevices, { chip = 'esp32p4' } = {}) {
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
  const writeBlock = (id, body) => {
    const dir = join(templates, 'code_blocks', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'block.yml'), JSON.stringify({ id, kind: 'driver', ...body }, null, 2))
  }
  writeBlock('drivers/demo_relay', {
    description: 'externally wired relay',
    params: { gpio: { type: 'int', required: true }, param_id: { type: 'string', default: 'APP_DRIVER_PARAM_POWER' } },
    param_refs: { param_id: 'bool' },
    slots: { config_defines: '#define {{prefix}}_RELAY_GPIO {{cfg.gpio}}' },
  })
  // A block that names esp_video itself, as drivers/camera_motion_v4l2 does
  // (`~2.4.1`, no target rule) — the shape the merge used to let win.
  writeBlock('drivers/demo_v4l2_camera', {
    description: 'a camera on the esp_video stack',
    params: { param_id: { type: 'string', default: 'APP_DRIVER_PARAM_POWER' } },
    param_refs: { param_id: 'bool' },
    idf_components: { 'espressif/esp_video': '~2.4.1' },
    slots: { config_defines: '#define {{prefix}}_CAMERA 1' },
  })

  const boards = join(root, 'boards')
  const boardDir = join(boards, 'pack_one', 'demo_board')
  mkdirSync(boardDir, { recursive: true })
  writeFileSync(join(boardDir, 'board_info.yaml'), `board: demo_board\nchip: ${chip}\n`)
  writeFileSync(join(boardDir, 'sdkconfig.defaults.board'), 'CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y\n')
  writeFileSync(join(boardDir, 'board_devices.yaml'), boardDevices)

  return {
    paths: { templatesDir: templates, baseFirmwareDir: base, boardsDir: boards },
    outDir: join(root, 'out'),
  }
}

const relay = { block: 'drivers/demo_relay', prefix: 'RELAY', cfg: { gpio: 20, param_id: 'APP_DRIVER_PARAM_POWER' } }
const camera = { block: 'drivers/demo_v4l2_camera', prefix: 'CAM', cfg: { param_id: 'APP_DRIVER_PARAM_POWER' } }

const product = (instances) => ({ id: 'demo', name: 'demo', description: 'demo', frameworks: [], instances })

const boardFile = (chip) => ({
  schema: 'zc-board/1',
  selected: 'demo-devkit',
  chip,
  bmgr: { board: 'demo_board', resolved_from: 'exact' },
})

const manifest = (outDir) =>
  parseYaml(readFileSync(join(outDir, 'main/idf_component.yml'), 'utf-8')).dependencies ?? {}

test('a P4 board that declares a camera pins esp_video 2.3.x, behind the camera gate', async (t) => {
  const { paths, outDir } = scaffold(t, WITH_CAMERA)
  await generate(paths, { product: product([relay]), board: boardFile('esp32p4'), chip: 'esp32p4', outDir })
  const deps = manifest(outDir)
  assert.deepEqual(deps['espressif/esp_video'], { version: '~2.3.0', rules: [P4_TARGET, CAMERA_GATE] })
  // The board manager itself is still there: the pin rides beside it.
  assert.ok(deps['espressif/esp_board_manager'])
})

test('on a P4 camera board the pin wins over a block that names esp_video, with no camera gate', async (t) => {
  const { paths, outDir } = scaffold(t, WITH_CAMERA)
  await generate(paths, { product: product([relay, camera]), board: boardFile('esp32p4'), chip: 'esp32p4', outDir })
  // Not the block's '~2.4.1', which fails on this IDF; and no camera gate,
  // because the block needs esp_video even when the board's camera is skipped.
  assert.deepEqual(manifest(outDir)['espressif/esp_video'], { version: '~2.3.0', rules: [P4_TARGET] })
})

test('an S31 board with a camera gets no pin, and a block keeps the esp_video it names', async (t) => {
  {
    const { paths, outDir } = scaffold(t, WITH_CAMERA, { chip: 'esp32s31' })
    await generate(paths, { product: product([relay]), board: boardFile('esp32s31'), chip: 'esp32s31', outDir })
    assert.equal(manifest(outDir)['espressif/esp_video'], undefined)
  }
  {
    const { paths, outDir } = scaffold(t, WITH_CAMERA, { chip: 'esp32s31' })
    await generate(paths, { product: product([relay, camera]), board: boardFile('esp32s31'), chip: 'esp32s31', outDir })
    assert.equal(manifest(outDir)['espressif/esp_video'], '~2.4.1')
  }
})

test('a P4 board with no camera keeps its manifest unchanged', async (t) => {
  const { paths, outDir } = scaffold(t, NO_CAMERA)
  await generate(paths, { product: product([relay]), board: boardFile('esp32p4'), chip: 'esp32p4', outDir })
  assert.equal(manifest(outDir)['espressif/esp_video'], undefined)
  assert.ok(manifest(outDir)['espressif/esp_board_manager'])
})

test('a product with no board never gets the pin — its Kconfig gate would name an unknown option', async (t) => {
  const { paths, outDir } = scaffold(t, WITH_CAMERA)
  await generate(paths, { product: product([relay]), board: null, chip: 'esp32p4', outDir })
  const deps = manifest(outDir)
  assert.equal(deps['espressif/esp_video'], undefined)
  assert.equal(deps['espressif/esp_board_manager'], undefined)
})
