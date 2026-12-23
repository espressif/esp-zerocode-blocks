// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// requires_blocks: a block names the blocks it cannot work without, and the
// engine adds them — before the first instance needing them, transitively,
// once — and refuses what it cannot add. Run against a fixture catalog, so no
// catalog block has to require anything for the rules to be exercised.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const behavior = (name, over = {}) => ({
  id: `behaviors/${name}`, kind: 'behavior', description: name, singleton: true,
  slots: { logic_init: `/* ${name} */` }, ...over,
})

const BLOCKS = [
  behavior('net', { needs_internet: true }),
  behavior('svc', { requires_blocks: ['behaviors/net'] }),
  behavior('app', { requires_blocks: ['behaviors/svc'] }),
  behavior('other', { requires_blocks: ['behaviors/net'] }),
  behavior('tuned', { params: { rate: { type: 'int', default: 5 } } }),
  behavior('uses_tuned', { requires_blocks: ['behaviors/tuned'] }),
  behavior('wifi', { provides_internet: true }),
  behavior('dflt'),
  behavior('uses_dflt', { requires_blocks: ['behaviors/dflt'] }),
  behavior('plain'),
  // Targets the engine must refuse.
  behavior('multi', { singleton: false }),
  behavior('needs_cfg', { params: { token: { type: 'string', required: true } } }),
  behavior('h2_only', { target: 'esp32h2' }),
  { id: 'drivers/relay_fx', kind: 'driver', description: 'relay', slots: {} },
  behavior('wants_multi', { requires_blocks: ['behaviors/multi'] }),
  behavior('wants_cfg', { requires_blocks: ['behaviors/needs_cfg'] }),
  behavior('wants_h2', { requires_blocks: ['behaviors/h2_only'] }),
  behavior('wants_driver', { requires_blocks: ['drivers/relay_fx'] }),
  behavior('wants_ghost', { requires_blocks: ['behaviors/ghost'] }),
  behavior('loop_a', { requires_blocks: ['behaviors/loop_b'] }),
  behavior('loop_b', { requires_blocks: ['behaviors/loop_a'] }),
  behavior('mid', { requires_blocks: ['behaviors/tuned'] }),
  behavior('top', { requires_blocks: ['behaviors/mid'] }),
  behavior('lib2'),
  behavior('dreq', { requires_blocks: ['behaviors/lib2'] }),
  behavior('fdreq', { requires_blocks: ['behaviors/lib2'] }),
  behavior('uses_dreq', { requires_blocks: ['behaviors/dreq'] }),
  behavior('s3only', { target: 'esp32s3', requires_blocks: ['behaviors/net'] }),
  { id: 'frameworks/fxfw', kind: 'framework', description: 'fxfw', defaults: ['behaviors/fdreq'] },
]
const MAP = new Map(BLOCKS.map((b) => [b.id, b]))

function scaffold(t, defaults = ['behaviors/dflt']) {
  const root = mkdtempSync(join(tmpdir(), 'zc-requires-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  mkdirSync(join(base, 'components/app_logic/include'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nvoid app_main(void) {\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  writeFileSync(join(base, 'defaults.yml'), `defaults: [${defaults.join(', ')}]\n`)
  writeFileSync(join(base, 'components/app_logic/include/app_logic.h'), '#pragma once\n')
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  for (const b of BLOCKS) {
    mkdirSync(join(templates, 'code_blocks', b.id), { recursive: true })
    writeFileSync(join(templates, 'code_blocks', b.id, 'block.yml'), JSON.stringify(b, null, 2))
  }
  return { paths: { templatesDir: templates, baseFirmwareDir: base }, out: join(root, 'out') }
}

const product = (instances, over = {}) => ({
  id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: [],
  instances: instances.map(([block, prefix, cfg]) => ({ block: `behaviors/${block}`, prefix, cfg: cfg ?? {} })),
  ...over,
})

const generate = (t, p, chip = 'esp32c6', defaults) => {
  const { paths, out } = scaffold(t, defaults)
  return eng.generate(paths, { product: p, outDir: out, chip, board: null })
}
const validate = (p, baseDefaults = ['behaviors/dflt']) => eng.validateProduct(p, MAP, { baseDefaults })
const compose = (p, { baseDefaults = [], frameworks = [], chip } = {}) =>
  eng.withDefaultsAndRequired(p, new Map(frameworks.map((f) => [f, MAP.get(`frameworks/${f}`)])), baseDefaults, MAP, chip)
const ids = (r) => r.product.instances.map((i) => i.block)
const order = (r) => r.blocks.filter((b) => b !== 'behaviors/dflt')

test('a required block is added right before the first instance needing it, its own requirement first', async (t) => {
  const r = await generate(t, product([['wifi', 'W'], ['plain', 'P'], ['app', 'APP'], ['other', 'O']]))
  assert.deepEqual(order(r), ['behaviors/wifi', 'behaviors/plain', 'behaviors/net', 'behaviors/svc', 'behaviors/app', 'behaviors/other'])
})

test('a block two instances require is added once', async (t) => {
  const r = await generate(t, product([['wifi', 'W'], ['other', 'O'], ['svc', 'S']]))
  assert.equal(r.blocks.filter((b) => b === 'behaviors/net').length, 1)
  assert.deepEqual(order(r), ['behaviors/wifi', 'behaviors/net', 'behaviors/other', 'behaviors/svc'])
})

test('an added instance gets the default prefix rule and default cfg', async (t) => {
  const p = compose(product([['uses_tuned', 'TUNED']])).product
  assert.deepEqual(p.instances[0], { block: 'behaviors/tuned', prefix: 'TUNED_2', cfg: {} })
})

test('a required block the product lists first is the one used, with its own cfg', async (t) => {
  const p = product([['tuned', 'MINE', { rate: 9 }], ['uses_tuned', 'U']])
  assert.deepEqual(validate(p).errors, [])
  const r = compose(p)
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.product.instances.map((i) => [i.block, i.prefix]), [['behaviors/tuned', 'MINE'], ['behaviors/uses_tuned', 'U']])
})

test('a required block the product lists AFTER its requirer is refused, not moved', async (t) => {
  const p = product([['uses_tuned', 'U'], ['tuned', 'MINE']])
  const errors = validate(p).errors.map((e) => e.message)
  assert.ok(errors.some((m) => /behaviors\/tuned is required by behaviors\/uses_tuned \(prefix=U\), so it must come before behaviors\/uses_tuned \(prefix=U\)/.test(m)), errors.join('\n'))
  await assert.rejects(generate(t, p), /behaviors\/tuned is required by behaviors\/uses_tuned/)
})

test('excluding a required block is an error naming both', async (t) => {
  const p = product([['uses_dflt', 'U']], { exclude: ['behaviors/dflt'] })
  const errors = validate(p).errors.map((e) => e.message)
  assert.ok(errors.some((m) => /exclude: 'behaviors\/dflt' is required by behaviors\/uses_dflt \(prefix=U\)/.test(m)), errors.join('\n'))
  await assert.rejects(generate(t, p), /exclude: 'behaviors\/dflt' is required by behaviors\/uses_dflt/)
})

test('a default an instance requires is placed before it, not appended after', async (t) => {
  const r = await generate(t, product([['plain', 'P'], ['uses_dflt', 'U']]))
  assert.deepEqual(r.blocks, ['behaviors/plain', 'behaviors/dflt', 'behaviors/uses_dflt'])
})

test('a block requiring a needs_internet block needs internet too', async (t) => {
  const offline = validate(product([['app', 'APP']])).errors.map((e) => e.message)
  assert.ok(offline.some((m) => /^behaviors\/net, behaviors\/svc, behaviors\/app needs internet, and nothing in this product brings up a network/.test(m)), offline.join('\n'))
  assert.deepEqual(validate(product([['wifi', 'W'], ['app', 'APP']])).errors, [])
  assert.equal(eng.needsInternet(MAP.get('behaviors/app'), MAP), true)
  assert.equal(eng.needsInternet(MAP.get('behaviors/tuned'), MAP), false)
  await assert.rejects(generate(t, product([['app', 'APP']]), 'esp32h2'), /behaviors\/net, behaviors\/svc, behaviors\/app needs internet over Wi-Fi, and esp32h2 has no Wi-Fi/)
})

test('a target the engine cannot add on its own is refused, with the reason', () => {
  const cases = [
    ['wants_multi', /behaviors\/multi' is not a singleton/],
    ['wants_cfg', /behaviors\/needs_cfg' needs cfg\.token/],
    ['wants_h2', /behaviors\/h2_only' is for esp32h2 only/],
    ['wants_driver', /drivers\/relay_fx' is a driver, which cannot be required/],
    ['wants_ghost', /behaviors\/ghost' is not a block/],
  ]
  for (const [name, re] of cases) {
    const errors = validate(product([['wifi', 'W'], [name, 'X']])).errors.map((e) => e.message)
    assert.ok(errors.some((m) => re.test(m)), `${name}: ${errors.join('\n')}`)
  }
})

test('a requirement cycle is refused', async (t) => {
  const errors = validate(product([['loop_a', 'A']])).errors.map((e) => e.message)
  assert.ok(errors.some((m) => /requires_blocks cycle: behaviors\/loop_a → behaviors\/loop_b → behaviors\/loop_a/.test(m)), errors.join('\n'))
  await assert.rejects(generate(t, product([['loop_a', 'A']])), /requires_blocks cycle/)
})

test('a cycle is the only error: the product is still checked with its defaults', () => {
  const r = compose(product([['loop_a', 'A'], ['net', 'N']]), { baseDefaults: ['behaviors/wifi'] })
  assert.ok(ids(r).includes('behaviors/wifi'), ids(r).join(', '))
  const errors = validate(product([['loop_a', 'A'], ['net', 'N']]), ['behaviors/wifi']).errors.map((e) => e.message)
  assert.deepEqual(errors, ['requires_blocks cycle: behaviors/loop_a → behaviors/loop_b → behaviors/loop_a'])
})

test('validateBlock refuses requires_blocks on a framework, a bad shape and the block itself', () => {
  const msgs = (b) => eng.validateBlock(b).errors.map((e) => e.message).join('\n')
  assert.match(msgs({ id: 'frameworks/fx', kind: 'framework', description: 'x', requires_blocks: ['behaviors/net'] }), /not a framework/)
  assert.match(msgs(behavior('x', { requires_blocks: 'behaviors/net' })), /must be a non-empty list/)
  assert.match(msgs(behavior('x', { requires_blocks: ['behaviors/x'] })), /names the block itself/)
  assert.equal(msgs(behavior('svc2', { requires_blocks: ['behaviors/net'] })), '')
})

test('a base default\'s requirement is added right before it', async (t) => {
  const r = await generate(t, product([['plain', 'P']]), 'esp32c6', ['behaviors/dreq'])
  assert.deepEqual(r.blocks, ['behaviors/plain', 'behaviors/lib2', 'behaviors/dreq'])
})

test('a framework default\'s requirement is added right before it', () => {
  const r = compose(product([['plain', 'P']], { frameworks: ['fxfw'] }), { frameworks: ['fxfw'] })
  assert.deepEqual(r.problems, [])
  assert.deepEqual(ids(r), ['behaviors/plain', 'behaviors/lib2', 'behaviors/fdreq'])
})

test('a default\'s requirement the product lists is the one used', () => {
  const r = compose(product([['lib2', 'MINE'], ['plain', 'P']]), { baseDefaults: ['behaviors/dreq'] })
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.product.instances.map((i) => [i.block, i.prefix]),
    [['behaviors/lib2', 'MINE'], ['behaviors/plain', 'P'], ['behaviors/dreq', 'DREQ']])
})

test('a default an instance requires moves up to it, its own requirement first, under its default prefix', () => {
  const r = compose(product([['plain', 'P'], ['uses_dreq', 'U']]), { baseDefaults: ['behaviors/dreq'] })
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.product.instances.map((i) => [i.block, i.prefix]),
    [['behaviors/plain', 'P'], ['behaviors/lib2', 'LIB2'], ['behaviors/dreq', 'DREQ'], ['behaviors/uses_dreq', 'U']])
})

test('excluding a default drops its requirement; excluding the requirement is an error naming the default', () => {
  const gone = compose(product([['plain', 'P']], { exclude: ['behaviors/dreq'] }), { baseDefaults: ['behaviors/dreq'] })
  assert.deepEqual(gone.problems, [])
  assert.deepEqual(ids(gone), ['behaviors/plain'])
  const refused = compose(product([['plain', 'P']], { exclude: ['behaviors/lib2'] }), { baseDefaults: ['behaviors/dreq'] })
  assert.deepEqual(refused.problems, [`exclude: 'behaviors/lib2' is required by behaviors/dreq (a default of this product) — drop it from exclude:, or drop behaviors/dreq (a default of this product)`])
})

test('each problem is reported once, in terms of the instances the product lists', () => {
  for (const listed of [[['loop_a', 'A']], [['loop_b', 'B']], [['loop_a', 'A'], ['loop_b', 'B']], [['loop_b', 'B'], ['loop_a', 'A']]]) {
    assert.deepEqual(compose(product(listed)).problems,
      ['requires_blocks cycle: behaviors/loop_a → behaviors/loop_b → behaviors/loop_a'], JSON.stringify(listed))
  }
  assert.deepEqual(compose(product([['uses_tuned', 'U'], ['tuned', 'MINE']])).problems, [
    'behaviors/tuned is required by behaviors/uses_tuned (prefix=U), so it must come before behaviors/uses_tuned (prefix=U) in instances: ' +
    '(it is at position 2, behaviors/uses_tuned (prefix=U) at 1). Init order is instance order — move it up, or drop it and the engine adds it in place',
  ])
  const transitive = compose(product([['top', 'T'], ['tuned', 'MINE']])).problems
  assert.equal(transitive.length, 1, transitive.join('\n'))
  assert.match(transitive[0], /^behaviors\/tuned is required by behaviors\/mid, which behaviors\/top \(prefix=T\) requires, so it must come before behaviors\/top \(prefix=T\)/)
  assert.deepEqual(compose(product([['wifi', 'W'], ['wants_multi', 'X']])).problems,
    ['behaviors/wants_multi (prefix=X) requires behaviors/multi, but \'behaviors/multi\' is not a singleton'])
  assert.deepEqual(validate(product([['loop_a', 'A']])).errors.map((e) => e.message).filter((m) => /requires_blocks|must come before/.test(m)),
    ['requires_blocks cycle: behaviors/loop_a → behaviors/loop_b → behaviors/loop_a'])
})

test('a requirer whose target is another chip requires nothing there; the validator, chip-less, follows it', async (t) => {
  assert.ok(!(await generate(t, product([['wifi', 'W'], ['s3only', 'S']]))).blocks.includes('behaviors/net'))
  await generate(t, product([['s3only', 'S']]), 'esp32h2')
  assert.ok((await generate(t, product([['wifi', 'W'], ['s3only', 'S']]), 'esp32s3')).blocks.includes('behaviors/net'))
  const errors = validate(product([['s3only', 'S']])).errors.map((e) => e.message)
  assert.ok(errors.some((m) => /behaviors\/s3only.*needs internet, and nothing in this product brings up a network/.test(m)), errors.join('\n'))
})
