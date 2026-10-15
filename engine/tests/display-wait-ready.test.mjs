#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * app_display_wait_ready(): product code waits for the screen before adding
 * to it. A setup that gives up (no LVGL port, no panel) says so, so the wait
 * returns ESP_ERR_NOT_SUPPORTED instead of waiting for cards that will never
 * exist.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate } = await import(join(ROOT, 'engine/dist/index.js'))

const PANEL = { id: 'drivers/fx_panel', kind: 'driver', description: 'panel', slots: { display_node_init: '{ s_disp = NULL; }' } }
const DISPLAY = { id: 'frameworks/display', kind: 'framework', description: 'display', slots: { main_init: 'ESP_ERROR_CHECK(app_display_init());' } }

test('a setup that gives up releases app_display_wait_ready()', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zc-gen-wait-ready-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nvoid app_main(void) {\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  for (const b of [PANEL, DISPLAY]) {
    mkdirSync(join(templates, 'code_blocks', b.id), { recursive: true })
    writeFileSync(join(templates, 'code_blocks', b.id, 'block.yml'), JSON.stringify(b, null, 2))
  }
  const outDir = join(root, 'out')
  await generate({ templatesDir: templates, baseFirmwareDir: base }, {
    product: { id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: ['display'], instances: [{ block: 'drivers/fx_panel', prefix: 'P', cfg: {} }] },
    board: null, chip: 'esp32s3', outDir,
  })
  const cpp = readFileSync(join(outDir, 'components/app_display/app_display.cpp'), 'utf-8')
  // Both ways the setup gives up (no LVGL port, no panel) mark it failed
  // before the task ends, and only the end of a full setup marks it ready.
  const setup = cpp.slice(cpp.indexOf('static void display_setup_task('))
  const quits = setup.slice(0, setup.indexOf('s_ready = true')).split('vTaskDelete(NULL);').length - 1
  assert.equal(quits, 2)
  assert.equal((setup.match(/s_failed = true;\s*vTaskDelete\(NULL\);/g) ?? []).length, 2)
  assert.match(cpp, /if \(s_failed\) \{\s*return ESP_ERR_NOT_SUPPORTED;/)
})
