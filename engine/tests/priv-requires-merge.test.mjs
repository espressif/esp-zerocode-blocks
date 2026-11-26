// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A block's cmake_priv_requires lands in the component's one PRIV_REQUIRES
// list inside idf_component_register — never in a list(APPEND ...) line above
// it, and never as a second PRIV_REQUIRES that replaces the first.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate } = await import(join(ROOT, 'engine/dist/index.js'))

const NEEDS = { id: 'behaviors/fx_needs', kind: 'behavior', description: 'needs', cmake_priv_requires: { app_logic: ['esp_timer'] }, slots: { logic_init: '/* needs */' } }

function scaffold(t, appLogicCmake) {
  const root = mkdtempSync(join(tmpdir(), 'zc-gen-privreq-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  mkdirSync(join(base, 'components/app_logic'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nvoid app_main(void) {\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  writeFileSync(join(base, 'components/app_logic/CMakeLists.txt'), appLogicCmake)
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  mkdirSync(join(templates, 'code_blocks', NEEDS.id), { recursive: true })
  writeFileSync(join(templates, 'code_blocks', NEEDS.id, 'block.yml'), JSON.stringify(NEEDS, null, 2))
  return { paths: { templatesDir: templates, baseFirmwareDir: base }, outDir: join(root, 'out') }
}

const product = { id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: [], instances: [{ block: NEEDS.id, prefix: 'N', cfg: {} }] }

test('a block requirement lands in idf_component_register, never in a list(APPEND ..._PRIV_REQUIRES) line', async (t) => {
  // The keyword alone on its line, and a product-requires line above the
  // register call: the requirement goes to the keyword's list, once.
  const { paths, outDir } = scaffold(t,
    'set(PRODUCT_PRIV_REQUIRES)\nlist(APPEND PRODUCT_PRIV_REQUIRES app_x)\n' +
    'idf_component_register(\n    SRCS "app_logic.cpp"\n    INCLUDE_DIRS "include"\n    PRIV_REQUIRES\n        app_driver ${PRODUCT_PRIV_REQUIRES}\n)\n')
  await generate(paths, { product, board: null, chip: 'esp32s3', outDir })
  const cmake = readFileSync(join(outDir, 'components/app_logic/CMakeLists.txt'), 'utf-8')
  assert.match(cmake, /list\(APPEND PRODUCT_PRIV_REQUIRES app_x\)\n/)
  assert.match(cmake, /    PRIV_REQUIRES\n        app_driver \$\{PRODUCT_PRIV_REQUIRES\} esp_timer\n/)
  assert.equal(cmake.match(/^\s*PRIV_REQUIRES\b/gm).length, 1)
})

test('a requirement the component already lists adds no second PRIV_REQUIRES', async (t) => {
  // The bug: a merge that changed nothing (every requirement already listed)
  // was taken for "no keyword found", and a second PRIV_REQUIRES was added,
  // which replaces the first list.
  const { paths, outDir } = scaffold(t,
    'idf_component_register(\n    SRCS "app_logic.cpp"\n    INCLUDE_DIRS "include"\n    PRIV_REQUIRES app_driver esp_timer\n)\n')
  await generate(paths, { product, board: null, chip: 'esp32s3', outDir })
  const cmake = readFileSync(join(outDir, 'components/app_logic/CMakeLists.txt'), 'utf-8')
  assert.equal(cmake.match(/^\s*PRIV_REQUIRES\b/gm).length, 1)
  assert.match(cmake, /PRIV_REQUIRES app_driver esp_timer\n/)
})
