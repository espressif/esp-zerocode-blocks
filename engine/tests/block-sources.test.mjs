// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A block's own source files (src/ beside block.yml) reach the generated
// tree's components/app_logic/ — .c/.cpp beside its sources, .h in include/ —
// only when the block is composed for that chip, and never over another file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const behavior = (name, over = {}) => ({
  id: `behaviors/${name}`, kind: 'behavior', description: name, singleton: true,
  slots: { logic_init: `/* ${name} */` }, ...over,
})

const NET_C = '#include "fx_net.h"\nint fx_net_answer(void) { return 42; }\n'
const NET_H = '#pragma once\nint fx_net_answer(void);\n'

const block = (id, over = {}) => ({ ...behavior(id.split('/').pop(), over), id, kind: id.split('/')[0].replace(/s$/, '') })

// [block, { file: content } | a src that is no directory]. A link is { link: target }.
const FIXTURES = [
  [behavior('fx_net'), { 'fx_net.c': NET_C, 'fx_net.h': NET_H, 'fx_net_util.cpp': '// util\n', '.DS_Store': 'finder\n' }],
  [behavior('fx_user', { requires_blocks: ['behaviors/fx_net'] }), {}],
  [behavior('fx_h2', { target: 'esp32h2' }), { 'fx_h2.c': '// h2\n' }],
  [block('drivers/fx_net'), { 'fx_net.c': '// same name\n' }],
  [block('device_types/fx_net'), { 'fx_net_UTIL.cpp': '// same name, other case\n' }],
  [behavior('zc'), { 'zc_behaviors.cpp': '// generated name\n' }],
  [behavior('app'), { 'app_Logic.h': '// base name, other case\n' }],
  [block('drivers/app'), { 'app_utils.h': '// another component\'s header\n' }],
  [block('device_types/app'), { 'app_driver_types.h': '// a header the engine writes elsewhere\n' }],
  [behavior('fx_sdk'), { 'esp_http_client.h': '// an SDK header\n' }],
  [behavior('fx_stray'), { 'fx_stray.txt': 'not a source\n' }],
  [behavior('fx_link'), { 'fx_link.c': { link: '../../fx_net/src/fx_net.c' } }],
  [behavior('fx_srcfile'), 'a file named src\n'],
  [behavior('fx_plain'), {}],
]

function scaffold(t, logicCmake) {
  const root = mkdtempSync(join(tmpdir(), 'zc-block-src-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  mkdirSync(join(base, 'components/app_logic/include'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nvoid app_main(void) {\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  writeFileSync(join(base, 'components/app_logic/include/app_logic.h'), '#pragma once\n')
  mkdirSync(join(base, 'components/app_utils/include'), { recursive: true })
  writeFileSync(join(base, 'components/app_utils/include/app_utils.h'), '#pragma once\n')
  if (logicCmake) writeFileSync(join(base, 'components/app_logic/CMakeLists.txt'), logicCmake)
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  for (const [b, files] of FIXTURES) {
    const dir = join(templates, 'code_blocks', b.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'block.yml'), JSON.stringify(b, null, 2))
    if (typeof files === 'string') { writeFileSync(join(dir, 'src'), files); continue }
    mkdirSync(join(dir, 'src'))
    for (const [name, body] of Object.entries(files)) {
      if (typeof body === 'string') writeFileSync(join(dir, 'src', name), body)
      else symlinkSync(body.link, join(dir, 'src', name))
    }
  }
  return { paths: { templatesDir: templates, baseFirmwareDir: base }, out: join(root, 'out') }
}

const product = (...names) => ({
  id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: [],
  instances: names.map((n) => ({ block: n.includes('/') ? n : `behaviors/${n}`, prefix: n.replace('/', '_').toUpperCase(), cfg: {} })),
})

async function gen(t, p, { chip = 'esp32c6', logicCmake } = {}) {
  const { paths, out } = scaffold(t, logicCmake)
  await eng.generate(paths, { product: p, outDir: out, chip, board: null })
  return (rel) => join(out, 'components/app_logic', rel)
}

test('a composed block\'s sources land in app_logic: .c/.cpp beside its sources, .h in include/', async (t) => {
  const at = await gen(t, product('fx_net'))
  assert.equal(readFileSync(at('fx_net.c'), 'utf8'), NET_C)
  assert.equal(readFileSync(at('fx_net_util.cpp'), 'utf8'), '// util\n')
  assert.equal(readFileSync(at('include/fx_net.h'), 'utf8'), NET_H)
  assert.ok(!existsSync(at('fx_net.h')))
})

test('a block the product does not compose contributes no source', async (t) => {
  const at = await gen(t, product('fx_plain'))
  assert.ok(!existsSync(at('fx_net.c')))
  assert.ok(!existsSync(at('include/fx_net.h')))
})

test('a required block brings its sources with it', async (t) => {
  const at = await gen(t, product('fx_user'))
  assert.equal(readFileSync(at('fx_net.c'), 'utf8'), NET_C)
})

test('a block scoped to another chip contributes no source', async (t) => {
  assert.ok(!existsSync((await gen(t, product('fx_h2')))('fx_h2.c')))
  assert.ok(existsSync((await gen(t, product('fx_h2'), { chip: 'esp32h2' }))('fx_h2.c')))
})

test('two blocks shipping the same file name, in any case, are refused, naming both', async (t) => {
  await assert.rejects(gen(t, product('fx_net', 'drivers/fx_net')), /drivers\/fx_net and behaviors\/fx_net both ship src\/fx_net\.c/)
  await assert.rejects(gen(t, product('fx_net', 'device_types/fx_net')), /device_types\/fx_net and behaviors\/fx_net both ship src\/fx_net_UTIL\.cpp/)
})

test('a source named like a file the generated app_logic already has, in any case, is refused', async (t) => {
  await assert.rejects(gen(t, product('zc')), /behaviors\/zc ships src\/zc_behaviors\.cpp, a name the generated tree already has \(components\/app_logic\/zc_behaviors\.cpp\)/)
  await assert.rejects(gen(t, product('app')), /behaviors\/app ships src\/app_Logic\.h, a name the generated tree already has \(components\/app_logic\/include\/app_logic\.h\)/)
})

test('a header named like any component\'s public header is refused: it would shadow it in app_logic', async (t) => {
  await assert.rejects(gen(t, product('drivers/app')), /drivers\/app ships src\/app_utils\.h, a name the generated tree already has \(components\/app_utils\/include\/app_utils\.h\)/)
  await assert.rejects(gen(t, product('device_types/app')), /device_types\/app ships src\/app_driver_types\.h, a name the generated tree already has \(components\/app_driver\/include\/app_driver_types\.h\)/)
})

test('a source not named after its block is refused, so it cannot take an SDK header\'s name', async (t) => {
  await assert.rejects(gen(t, product('fx_sdk')), /behaviors\/fx_sdk: src\/esp_http_client\.h is not named after the block — every source is fx_sdk\.<ext> or fx_sdk_<name>\.<ext>/)
})

test('src/ holds only .c, .cpp and .h files, no link, and is a directory; dotfiles are skipped', async (t) => {
  await assert.rejects(gen(t, product('fx_stray')), /behaviors\/fx_stray: src\/fx_stray\.txt is not a \.c, \.cpp or \.h file/)
  await assert.rejects(gen(t, product('fx_link')), /behaviors\/fx_link: src\/fx_link\.c is a link/)
  await assert.rejects(gen(t, product('fx_srcfile')), /behaviors\/fx_srcfile: src is not a directory/)
  const at = await gen(t, product('fx_net'))
  assert.ok(!readdirSync(at('.')).includes('.DS_Store'))
  assert.ok(!readdirSync(at('include')).includes('.DS_Store'))
})

test('a base that lists app_logic\'s sources gets the block sources added to the list', async (t) => {
  const at = await gen(t, product('fx_net'), {
    logicCmake: 'idf_component_register(\n    SRCS "app_logic.cpp"\n    INCLUDE_DIRS "include"\n)\n',
  })
  const cmake = readFileSync(at('CMakeLists.txt'), 'utf8')
  const srcs = /SRCS (.*)/.exec(cmake)[1]
  assert.match(srcs, /"fx_net\.c"/)
  assert.match(srcs, /"fx_net_util\.cpp"/)
  assert.doesNotMatch(cmake, /fx_net\.h/)
})

test('APP_LOGIC_GENERATED_FILES names every file genAppLogic can write', () => {
  const r = (id, kind = 'behavior', over = {}) => ({
    block: { id, kind, description: id, ...over }, prefix: id.split('/').pop().toUpperCase(), cfg: {},
    slots: { logic_init: '/* x */' },
  })
  const out = eng.genAppLogic([
    r('behaviors/nvs_persist_x'), r('behaviors/factory_reset_x'), r('behaviors/console_x'),
    r('behaviors/identify_x'), r('behaviors/auto_x'), r('behaviors/boot_x'), r('behaviors/anything'),
    r('drivers/button_x', 'driver', { idf_components: { 'espressif/button': '*' } }),
  ])
  const written = ['app_logic.cpp', ...out.parts.map((p) => p.name), ...(out.buttonRegistryHeader ? ['app_button_registry.h'] : [])]
  assert.equal(written.length, 11)
  for (const name of written) assert.ok(eng.APP_LOGIC_GENERATED_FILES.includes(name), name)
  for (const [, category] of eng.LOGIC_CATEGORY_PATTERNS) {
    assert.ok(eng.APP_LOGIC_GENERATED_FILES.includes(`${category}.cpp`), `${category}.cpp`)
  }
})
