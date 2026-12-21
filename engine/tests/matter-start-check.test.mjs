// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// frameworks/matter disables assertions, which turns ESP_ERROR_CHECK into a
// no-op, so app_matter_init() checks esp_matter::start() itself: a device whose
// Matter stack did not start must not log "Matter initialized".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

test('a failed esp_matter::start() is logged and returned before "Matter initialized"', () => {
  const src = eng.genAppMatterCpp([])
  assert.doesNotMatch(src, /ESP_ERROR_CHECK\(esp_matter::start/)
  const check = src.indexOf('esp_err_t start_err = esp_matter::start(app_matter_event_cb);')
  const ret = src.indexOf('return start_err;', check)
  assert.ok(check > 0 && ret > check, 'start() result is checked and returned')
  assert.match(src.slice(check, ret), /ESP_LOGE\(TAG, "Matter start failed: 0x%x", start_err\);/)
  assert.ok(src.indexOf('"Matter initialized"') > ret, 'success is logged only after the check')
})
