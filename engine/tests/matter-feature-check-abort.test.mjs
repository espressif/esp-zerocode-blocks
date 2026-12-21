// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A cluster that lacks a mandatory feature must abort at boot. esp_matter does
// that with assert(false) in ABORT_CLUSTER_CREATE, so the app_matter CMakeLists
// compiles that one file without NDEBUG; the block's copy says the same.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { matterGlue } from '../dist/frameworks/matter.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const UTILS = '${zc_matter_dir}/components/esp_matter/data_model/generated/esp_matter_data_model_utils.cpp'

const emitted = () =>
  matterGlue.files({ rendered: [], features: {} }).find((f) => f.path === 'components/app_matter/CMakeLists.txt').content

test('the emitted CMakeLists compiles only esp_matter_data_model_utils.cpp without NDEBUG', () => {
  const cmake = emitted()
  assert.ok(cmake.includes(`"${UTILS}"`), 'names the file that holds ABORT_CLUSTER_CREATE')
  assert.match(cmake, /TARGET_DIRECTORY \$\{zc_matter_lib\}\s+PROPERTIES COMPILE_OPTIONS "-UNDEBUG"/)
  assert.match(cmake, /idf_component_get_property\(zc_matter_lib espressif__esp_matter COMPONENT_LIB\)/)
  assert.match(cmake, /idf_component_get_property\(zc_matter_dir espressif__esp_matter COMPONENT_DIR\)/)
  assert.match(cmake, /if\(NOT CMAKE_BUILD_EARLY_EXPANSION\)/)
  assert.equal(cmake.match(/-UNDEBUG/g).length, 1, 'one file, one option')
})

test("the block's CMakeLists carries the same lines", () => {
  const block = readFileSync(join(ROOT, 'code_blocks/frameworks/matter/components/app_matter/CMakeLists.txt'), 'utf8')
  const tail = (s) => s.slice(s.indexOf('# esp_matter rejects'))
  assert.ok(block.includes('# esp_matter rejects'))
  assert.equal(tail(block), tail(emitted()))
})
