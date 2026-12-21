#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * app_rainmaker_prov_payload() reads what a handler on APP_NETWORK_EVENT
 * caught. app_network_init() is what creates the default event loop, and a
 * handler registered before it is refused with ESP_ERR_INVALID_STATE; one
 * registered after app_network_start() misses the first QR event.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate } = await import(join(ROOT, 'engine/dist/index.js'))

test('the provisioning payload handler sits between app_network_init and app_network_start', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zc-gen-rmaker-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nvoid app_main(void) {\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  const fw = join(templates, 'code_blocks', 'frameworks/rainmaker')
  mkdirSync(fw, { recursive: true })
  writeFileSync(join(fw, 'block.yml'), JSON.stringify({
    id: 'frameworks/rainmaker', kind: 'framework', description: 'rainmaker',
    slots: { main_init: 'ESP_ERROR_CHECK(app_rainmaker_init());' },
  }))
  const outDir = join(root, 'out')
  await generate({ templatesDir: templates, baseFirmwareDir: base }, {
    product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: ['rainmaker'], instances: [] },
    board: null, chip: 'esp32c3', outDir,
  })
  const cpp = readFileSync(join(outDir, 'components/app_rainmaker/app_rainmaker.cpp'), 'utf-8')
  const init = cpp.slice(cpp.indexOf('esp_err_t app_rainmaker_init(void)'))
  const network = init.indexOf('app_network_init();')
  assert.ok(network > 0, 'app_network_init() is in app_rainmaker_init')
  const prov = init.indexOf('APP_NETWORK_EVENT_QR_DISPLAY, rainmaker_prov_event_cb')
  const start = init.indexOf('app_network_start(')
  assert.ok(prov > network && prov < start, 'the provisioning handler sits between app_network_init() and app_network_start()')
  assert.match(cpp, /bool app_rainmaker_prov_payload\(char \*out, size_t len\)/)
  assert.doesNotMatch(cpp, /nvs_flash_erase/)
})
