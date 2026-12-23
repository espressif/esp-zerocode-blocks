// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// scripts/check.py on requires_blocks and on a block's own sources (src/):
// run over a copy of this repo with fixture blocks added, once with every
// rule broken (each error must be reported) and once with them all kept
// (the copy must pass, so the errors above are not noise).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

function repoCopy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'zc-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const p of ['code_blocks', 'product_configurations', 'base_firmware', 'baselines', 'chips.txt', 'engine/src', 'scripts']) {
    cpSync(join(ROOT, p), join(dir, p), { recursive: true })
  }
  // check.py runs the service files through the built engine (npm test builds first).
  cpSync(join(ROOT, 'engine/dist'), join(dir, 'engine/dist'), { recursive: true })
  // package.json says the built engine is an ES module; without it a Node
  // before 20.19 loads engine/dist as CommonJS and check-services.mjs fails.
  cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'))
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
  return dir
}

/** Write `code_blocks/<id>/block.yml` (authoring format) and its src/ files;
 *  `{ link }` makes a symlink, a string `src` a file named src. */
function block(root, id, yml, src = {}) {
  const dir = join(root, 'code_blocks', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'block.yml'), `description: fixture ${id}\n${yml}`)
  if (typeof src === 'string') return writeFileSync(join(dir, 'src'), src)
  for (const [name, body] of Object.entries(src)) {
    mkdirSync(join(dir, 'src'), { recursive: true })
    if (typeof body === 'string') writeFileSync(join(dir, 'src', name), body)
    else symlinkSync(body.link, join(dir, 'src', name))
  }
}

const check = (root) => spawnSync('python3', [join(root, 'scripts/check.py')], { encoding: 'utf8' })

const GOOD = (root) => {
  block(root, 'behaviors/zz_net', 'singleton: true\n', {
    'zz_net.h': '#pragma once\n#include <freertos/FreeRTOS.h>\n#include <freertos/task.h>\nvoid zz_net_start(void);\n',
    'zz_net.c': '#include "zz_net.h"\nvoid zz_net_start(void) { vTaskDelay(pdMS_TO_TICKS(10)); }\n',
    'zz_net_queue.cpp': '#include <freertos/FreeRTOS.h>\n#include <freertos/task.h>\nstatic TaskHandle_t s_task;\n',
    '.DS_Store': 'finder\n',
  })
  block(root, 'behaviors/zz_user', 'singleton: true\nrequires_blocks: [behaviors/zz_net]\n')
  block(root, 'behaviors/zz_top', 'requires_blocks: [behaviors/zz_user]\n')
}

test('check.py passes a block that requires a block and ships sources by the rules', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  const r = check(root)
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test('the assembled catalog carries a block\'s src/ as it is', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  const out = join(root, 'assembled')
  const r = spawnSync('python3', [join(root, 'scripts/assemble_blocks.py'), '--out', out], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const net = join(out, 'behaviors/zz_net')
  assert.equal(readFileSync(join(net, 'src/zz_net.c'), 'utf8'), readFileSync(join(root, 'code_blocks/behaviors/zz_net/src/zz_net.c'), 'utf8'))
  assert.ok(existsSync(join(net, 'src/zz_net.h')))
  assert.ok(!existsSync(join(net, 'src/.DS_Store')), 'a dotfile is not published')
  assert.match(readFileSync(join(out, 'behaviors/zz_user/block.yml'), 'utf8'), /^requires_blocks: \[behaviors\/zz_net\]$/m)
})

test('library.json names a block\'s requires_blocks, and no other block\'s', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  const r = spawnSync('python3', [join(root, 'scripts/build_library_index.py')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const blocks = new Map(JSON.parse(r.stdout).blocks.map((b) => [b.id, b]))
  assert.deepEqual(blocks.get('behaviors/zz_user').requires_blocks, ['behaviors/zz_net'])
  assert.ok(!('requires_blocks' in blocks.get('behaviors/zz_net')))
})

test('check.py reports every broken requires_blocks and src/ rule', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  block(root, 'behaviors/zz_multi', '')
  block(root, 'behaviors/zz_cfg', 'singleton: true\nparams:\n  token: { type: string, required: true }\n')
  block(root, 'behaviors/zz_h2', 'singleton: true\ntarget: esp32h2\n')
  block(root, 'behaviors/zz_wants', 'requires_blocks: [behaviors/zz_ghost, behaviors/zz_multi, behaviors/zz_cfg, behaviors/zz_h2, drivers/relay]\n')
  block(root, 'behaviors/zz_shape', 'requires_blocks: behaviors/zz_net\n')
  block(root, 'behaviors/zz_loop_a', 'singleton: true\nrequires_blocks: [behaviors/zz_loop_b]\n')
  block(root, 'behaviors/zz_loop_b', 'singleton: true\nrequires_blocks: [behaviors/zz_loop_a]\n')
  block(root, 'frameworks/zz_fw', 'chips: [esp32c6]\nradio: false\nrequires_blocks: [behaviors/zz_net]\n', { 'zz_fw.c': '// fw\n' })
  block(root, 'drivers/zz_net', '', { 'zz_net_QUEUE.cpp': '// same name as zz_net_queue.cpp, other case\n' })
  block(root, 'behaviors/zc', '', { 'zc_behaviors.cpp': '// engine name\n' })
  block(root, 'behaviors/app', '', {
    'app_logic.h': '// base name\n',
    'app_utils.h': '// the base app_utils component\'s header\n', 'app_matter.h': '// a framework component\'s header\n',
    'app_config.h': '// a header the engine writes\n',
  })
  block(root, 'behaviors/zz_misc', '', {
    'zz_misc_notes.md': 'x\n', 'esp_http_client.h': '// an SDK header\n', 'zz_misc_link.c': { link: '../../zz_net/src/zz_net.c' },
  })
  block(root, 'behaviors/zz_srcfile', '', 'a file named src\n')
  block(root, 'behaviors/zz_rules', '', {
    'zz_rules_i2c.c': '#include <driver/i2c.h>\n',
    'zz_rules_rtos.c': 'void f(void) { vTaskDelay(1); }\n',
    'zz_rules_reset.c': 'void g(void) { nvs_flash_erase(); }\n',
    'zz_rules_bus.c': 'void h(void) { i2c_master_transmit(0, 0, 0, 0); }\n',
    'zz_rules_cam.c': 'void k(void) { esp_camera_init(0); }\n',
  })
  const r = check(root)
  assert.notEqual(r.status, 0)
  const expected = [
    /behaviors\/zz_wants: requires_blocks: "behaviors\/zz_ghost" is not a block/,
    /behaviors\/zz_wants: requires_blocks: "behaviors\/zz_multi" is not a singleton/,
    /behaviors\/zz_wants: requires_blocks: "behaviors\/zz_cfg" needs cfg\.token/,
    /behaviors\/zz_wants: requires_blocks: "behaviors\/zz_h2" is for esp32h2 only/,
    /behaviors\/zz_wants: requires_blocks: "drivers\/relay" cannot be required/,
    /behaviors\/zz_shape: requires_blocks: must be a non-empty list of block ids/,
    /requires_blocks cycle: behaviors\/zz_loop_a → behaviors\/zz_loop_b → behaviors\/zz_loop_a/,
    /frameworks\/zz_fw: requires_blocks: is for blocks a product lists as instances/,
    /frameworks\/zz_fw: src\/: only a block a product lists as an instance ships sources/,
    /behaviors\/zz_net: src\/zz_net_queue\.cpp is also shipped by drivers\/zz_net/,
    /behaviors\/zc: src\/zc_behaviors\.cpp is a name the generated tree already has \(components\/app_logic\/zc_behaviors\.cpp\)/,
    /behaviors\/app: src\/app_logic\.h is a name the generated tree already has \(base_firmware\/components\/app_logic\/include\/app_logic\.h\)/,
    /behaviors\/app: src\/app_utils\.h is a name the generated tree already has \(base_firmware\/components\/app_utils\/include\/app_utils\.h\)/,
    /behaviors\/app: src\/app_matter\.h is a name the generated tree already has \(code_blocks\/frameworks\/matter\/components\/app_matter\/include\/app_matter\.h\)/,
    /behaviors\/app: src\/app_config\.h is a name the generated tree already has \(components\/app_config\/include\/app_config\.h \(written by the engine\)\)/,
    /behaviors\/zz_misc: src\/zz_misc_notes\.md is not a \.c, \.cpp or \.h file/,
    /behaviors\/zz_misc: src\/esp_http_client\.h is not named after the block — every source is zz_misc\.<ext> or zz_misc_<name>\.<ext>/,
    // check.py's own line: the assembler, which check.py also runs, refuses a link too
    /^ERROR behaviors\/zz_misc: src\/zz_misc_link\.c is a link/m,
    /behaviors\/zz_srcfile: src is not a directory/,
    /behaviors\/zz_rules: src\/zz_rules_i2c\.c includes the legacy <driver\/i2c\.h>/,
    /behaviors\/zz_rules: src\/zz_rules_rtos\.c uses the FreeRTOS task API but does not include <freertos\/task\.h>/,
    /behaviors\/zz_rules: src\/zz_rules_reset\.c calls nvs_flash_erase\(\) directly/,
    /behaviors\/zz_rules: src\/zz_rules_bus\.c performs bus transactions but the block declares neither/,
    /behaviors\/zz_rules: slots or src\/ call esp_camera_init\(\)/,
  ]
  for (const re of expected) assert.match(r.stdout, re)
  assert.equal(r.stdout.match(/requires_blocks cycle/g).length, 1, 'one report per cycle')
  assert.doesNotMatch(r.stdout, /zz_net\.c uses the FreeRTOS/, 'an include through the block\'s own header counts')
  assert.doesNotMatch(r.stdout, /^ERROR behaviors\/zz_(user|top):|^ERROR behaviors\/zz_net: (?!src\/zz_net_queue\.cpp is also shipped)/m, 'the good fixtures stay clean')
})

test('the assembler refuses a link in src/, as check.py and the engine do', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  block(root, 'behaviors/zz_link', '', { 'zz_link.c': { link: '../../zz_net/src/zz_net.c' } })
  const r = spawnSync('python3', [join(root, 'scripts/assemble_blocks.py'), '--out', join(root, 'assembled')], { encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /behaviors\/zz_link: src\/zz_link\.c is a link/)
})

test('check.py runs service files through the engine and checks every name of one', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  block(root, 'behaviors/zz_wants_svc', 'singleton: true\nrequires_blocks: [services/github, services/zz_ghost]\n')
  block(root, 'behaviors/zz_ns', 'device_data:\n  namespace: zcs_mine\n  keys:\n    - { key: k, type: data, encoding: string }\n')
  const svc = join(root, 'code_blocks/services/zz_plain')
  mkdirSync(svc, { recursive: true })
  writeFileSync(join(svc, 'service.yml'), 'schema: zc-service/1\nid: zz_plain\nname: Plain\ndescription: d\nbase_url: http://example.com\nauth: { type: none }\nendpoints:\n  get: { method: GET, path: /x, test: true }\n')
  mkdirSync(join(root, 'code_blocks/services/zz_empty'))
  const prod = join(root, 'product_configurations/zz-svc-product')
  mkdirSync(join(prod, 'app_logic'), { recursive: true })
  writeFileSync(join(prod, 'product.yml'), 'id: zz-svc-product\nname: x\ndescription: x\nframeworks: []\nservices: [github, zz_nope]\ninstances:\n  - block: services/open_meteo\n    prefix: OM\n')
  writeFileSync(join(prod, 'app_logic', 'notes.md'), 'x\n')
  const r = check(root)
  assert.notEqual(r.status, 0)
  for (const re of [
    /ERROR behaviors\/zz_wants_svc: requires_blocks: "services\/zz_ghost" is not a service/,
    /ERROR behaviors\/zz_ns: device_data\.namespace "zcs_mine": zcs_ and zcp_ are kept for service files/,
    /ERROR services\/zz_plain: base_url must start with https:\/\//,
    /ERROR services\/zz_empty: no service\.yml/,
    /ERROR zz-svc-product: services: unknown service "zz_nope"/,
    /ERROR zz-svc-product: app_logic\/notes\.md: only \.c, \.cpp and \.h files/,
  ]) assert.match(r.stdout, re)
  assert.doesNotMatch(r.stdout, /services\/github"|"github"|instance 0: unknown block "services\/open_meteo"/, 'a real service passes')
})

test('check.py holds net_client_ids to what a block registers, and keeps zc_svc_ for generated code', (t) => {
  const root = repoCopy(t)
  const src = (extra = '') => `#include "net_client.h"
#define ZZ_POLL "zz.poll"
esp_err_t zz_a_start(void)
{
    net_client_dest_cfg_t d = { .id = "zz", .base_url = "https://zz.example.org" };
    net_client_handler_cfg_t h = { .id = ZZ_POLL };
    ${extra}
    net_client_handler_register(&h);
    return net_client_register(&d, NULL);
}
`
  const requires = 'requires_blocks: [behaviors/net_client]\n'
  block(root, 'behaviors/zz_a', `singleton: true\n${requires}net_client_ids: [zz, zz.poll]\n`, { 'zz_a.c': src() })
  let r = check(root)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  block(root, 'behaviors/zz_a', `singleton: true\n${requires}net_client_ids: [zz, zz.gone]\n`, { 'zz_a.c': src('int zc_svc_mine = 0; (void)zc_svc_mine;') })
  block(root, 'behaviors/zz_b', 'net_client_ids: [zz]\n')
  block(root, 'behaviors/zz_c', 'net_client_ids: [an_id_past_fifteen]\n')
  r = check(root)
  assert.notEqual(r.status, 0)
  const out = r.stdout + r.stderr
  for (const re of [
    /behaviors\/zz_a.*registers "zz\.poll" with net_client but does not list it/,
    /behaviors\/zz_a.*net_client_ids lists "zz\.gone", but no source of the block holds it/,
    /zz_a\.c.*names something zc_svc_\*/,
    /behaviors\/zz_b.*registers nothing with net_client/,
    /behaviors\/zz_c.*ids of 1\.\.15 characters/,
  ]) assert.match(out, re)
})
