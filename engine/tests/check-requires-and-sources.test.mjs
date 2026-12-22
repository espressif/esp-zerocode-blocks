// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// scripts/check.py on requires_blocks:
// run over a copy of this repo with fixture blocks added, once with every
// rule broken (each error must be reported) and once with them all kept
// (the copy must pass, so the errors above are not noise).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  return dir
}

/** Write `code_blocks/<id>/block.yml` (authoring format). */
function block(root, id, yml) {
  const dir = join(root, 'code_blocks', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'block.yml'), `description: fixture ${id}\n${yml}`)
}

const check = (root) => spawnSync('python3', [join(root, 'scripts/check.py')], { encoding: 'utf8' })

const GOOD = (root) => {
  block(root, 'behaviors/zz_net', 'singleton: true\n')
  block(root, 'behaviors/zz_user', 'singleton: true\nrequires_blocks: [behaviors/zz_net]\n')
  block(root, 'behaviors/zz_top', 'requires_blocks: [behaviors/zz_user]\n')
}

test('check.py passes a block that requires a block by the rules', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  const r = check(root)
  assert.equal(r.status, 0, r.stdout + r.stderr)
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

test('check.py reports every broken requires_blocks rule', (t) => {
  const root = repoCopy(t)
  GOOD(root)
  block(root, 'behaviors/zz_multi', '')
  block(root, 'behaviors/zz_cfg', 'singleton: true\nparams:\n  token: { type: string, required: true }\n')
  block(root, 'behaviors/zz_h2', 'singleton: true\ntarget: esp32h2\n')
  block(root, 'behaviors/zz_wants', 'requires_blocks: [behaviors/zz_ghost, behaviors/zz_multi, behaviors/zz_cfg, behaviors/zz_h2, drivers/relay]\n')
  block(root, 'behaviors/zz_shape', 'requires_blocks: behaviors/zz_net\n')
  block(root, 'behaviors/zz_loop_a', 'singleton: true\nrequires_blocks: [behaviors/zz_loop_b]\n')
  block(root, 'behaviors/zz_loop_b', 'singleton: true\nrequires_blocks: [behaviors/zz_loop_a]\n')
  block(root, 'frameworks/zz_fw', 'chips: [esp32c6]\nradio: false\nrequires_blocks: [behaviors/zz_net]\n')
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
  ]
  for (const re of expected) assert.match(r.stdout, re)
  assert.equal(r.stdout.match(/requires_blocks cycle/g).length, 1, 'one report per cycle')
  assert.doesNotMatch(r.stdout, /^ERROR behaviors\/zz_(net|user|top):/m, 'the good fixtures stay clean')
})
