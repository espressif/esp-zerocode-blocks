// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// scripts/block-tests.mjs: what a block's tests/ folder may declare, and
// which tests a change selects (tests/emu/README.md).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { acrossSetups, affected, casesOf, checkManifest, findCases, parseLane, selectedBy } = await import(join(ROOT, 'scripts/block-tests.mjs'))

const ctx = { block: 'drivers/relay', files: ['test.yml', 'test_toggle.c'], chips: ['esp32c6', 'esp32s3'] }
const good = { schema: 'zc-block-test/1', product: { instances: [{ block: 'drivers/relay', prefix: 'R', cfg: {} }] } }

test('a manifest that composes its block is accepted', () => {
  assert.deepEqual(checkManifest(good, ctx), [])
  assert.deepEqual(checkManifest({ ...good, product: { services: ['discord'] } }, { ...ctx, block: 'services/discord' }), [])
  assert.deepEqual(checkManifest({ ...good, product: { frameworks: ['matter'] } }, { ...ctx, block: 'frameworks/matter' }), [])
  assert.deepEqual(checkManifest({ ...good, parts: { load: { part: 'relay', pins: { IN: 7 }, addr: '0x45' } } }, ctx), [])
})

test('a manifest is refused for what would run the wrong thing', () => {
  const refused = (doc, word) => assert.match(checkManifest(doc, ctx).join('\n'), word)
  refused({ ...good, schema: 'zc-block-test/2' }, /schema/)
  refused({ ...good, product: { instances: [{ block: 'drivers/led', prefix: 'L' }] } }, /does not compose drivers\/relay/)
  refused({ ...good, chips: ['esp8266'] }, /not in chips.txt/)
  refused({ ...good, tier: 'nightly' }, /tier/)
  refused({ ...good, wires: {} }, /unknown key 'wires'/)
  refused({ ...good, parts: { load: { part: 'relay', pins: { IN: '7' } } } }, /pin IN must be a GPIO number/)
  refused({ ...good, parts: { load: { part: 'relay' } } }, /pins must map/)
  refused({ ...good, parts: { Load: { part: 'relay', pins: { IN: 7 } } } }, /part name 'Load'/)
  refused({ ...good, parts: { load: { part: 'relay', pins: { IN: 7 }, module: 'x.wasm' } } }, /unknown key 'module'/)
  assert.deepEqual(checkManifest({ ...good, mocks: ['http'] }, ctx), [])
  refused({ ...good, mocks: ['dns'] }, /mock 'dns' is not one of: http/)
  refused({ ...good, mocks: 'http' }, /mocks must be a list/)
  refused({ ...good, tier: 'live', mocks: ['http'] }, /cannot mock the network/)
  refused({ ...good, sources: ['test_missing.c'] }, /not in the tests folder/)
  refused({ ...good, sources: ['../x.c'] }, /not named/)
  refused({ ...good, device_data: { 'zc_tg/token': 'the-token-itself' } }, /environment variable/)
  refused({ ...good, device_data: { token: 'ZC_TEST_TOKEN' } }, /<namespace>\/<key>/)
})

test('cases are read from the sources, with their tags', () => {
  assert.deepEqual(findCases('TEST_CASE("it toggles", "[relay][host]")\n{\n}\nTEST_CASE( "boots off" , "[relay]" )'), [
    { name: 'it toggles', tags: ['relay', 'host'] },
    { name: 'boots off', tags: ['relay'] },
  ])
})

test('a [host] case no script names is refused, and so is a name the console cannot carry', () => {
  const src = { 'test_a.c': 'TEST_CASE("it toggles", "[host]") {}\nTEST_CASE("say \\"hi\\"", "[x]") {}\nTEST_CASE("boots off", "[x]") {}\nTEST_CASE("boots off", "[x]") {}' }
  const read = f => src[f]
  const none = casesOf(['test_a.c'], read, []).problems.join('\n')
  assert.match(none, /"it toggles" is tagged \[host\]/)
  assert.match(none, /"boots off" is declared twice/)
  assert.doesNotMatch(casesOf(['test_a.c'], read, ["dut.run_case('it toggles')"]).problems.join('\n'), /it toggles/)
  assert.match(casesOf(['test_b.c'], () => 'TEST_CASE("a; reboot", "[x]") {}').problems.join('\n'), /may hold/)
  assert.match(casesOf(['test_c.c'], () => 'TEST_CASE(NAME, "[x]") {}').problems.join('\n'), /declare no TEST_CASE/)
})

test('test code that would never run is refused', () => {
  const setup = (dir, name, sources, id = `${dir}-${name}`) => ({ dir, setup: name, file: `${dir}/${name}.yml`, sources, product: { id } })
  const files = { a: ['live.yml', 'mocked.yml', 'test_live.c', 'test_mocked.c', 'pytest_a.py'], b: ['test.yml', 'test_b.c'] }
  const scripts = { 'a/pytest_a.py': "@pytest.mark.zc_setup('live')\nmocked = pytest.mark.zc_setup( \"mocked\")" }
  const across = (loaded, texts = scripts) => acrossSetups(loaded, dir => files[dir], file => texts[file]).map(p => `${p.file}: ${p.text}`).join('\n')
  const good = [setup('a', 'live', ['test_live.c']), setup('a', 'mocked', ['test_mocked.c']), setup('b', 'test', ['test_b.c'])]
  assert.equal(across(good), '')
  assert.match(across([setup('a', 'live', ['test_live.c']), setup('a', 'mocked', ['test_live.c'])]), /a\/test_mocked.c: no setup lists it/)
  assert.match(across(good, { 'a/pytest_a.py': "zc_setup('mockd')" }), /zc_setup\('mockd'\) names no setup of this folder \(live, mocked\)/)
  assert.match(across([...good, setup('b', 'other', ['test_b.c'], 'a-live')]), /b\/other.yml: its firmware would be named like that of a\/live.yml/)
})

test('a lane is <i>/<n> within range', () => {
  assert.deepEqual(parseLane('2/3'), { index: 2, total: 3 })
  for (const bad of ['', '0/3', '4/3', '2', '2/0', 'a/b', '1/3x']) assert.equal(parseLane(bad), null, bad)
})

test('a hermetic test follows what it is built from; a live one only its own block', () => {
  const hermetic = { block: 'services/discord', tier: 'hermetic', uses: ['behaviors/net_client', 'services/discord'] }
  const live = { ...hermetic, tier: 'live' }
  const diff = files => affected(files)
  assert.equal(selectedBy(diff(['code_blocks/behaviors/net_client/src/net_client.c']), hermetic), true)
  assert.equal(selectedBy(diff(['code_blocks/behaviors/net_client/src/net_client.c']), live), false)
  assert.equal(selectedBy(diff(['code_blocks/services/discord/tests/test_send.c']), live), true)
  assert.equal(selectedBy(diff(['engine/src/generator.ts']), hermetic), true)
  assert.equal(selectedBy(diff(['engine/src/generator.ts']), live), false)
  assert.equal(selectedBy(diff(['README.md', 'code_blocks/drivers/relay/block.yml']), hermetic), false)
  for (const f of ['.gitlab-ci.yml', 'scripts/ci-esp-emu.sh', 'package-lock.json', 'pins.env']) assert.equal(selectedBy(diff([f]), hermetic), true, f)
  assert.equal(selectedBy(diff(['tests/emu/zc_block_tests.py']), { block: 'selftest', tier: 'live', uses: [] }), true)
})

test('a tests/ folder is left out of the assembled catalog, for a block and for a service', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'zc-bt-asm-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(out, 'code_blocks'),
    '--products-out', join(out, 'product_configurations')], { stdio: 'ignore' })
  const withTests = root => readdirSync(root).flatMap(kind => readdirSync(join(root, kind))
    .filter(id => existsSync(join(root, kind, id, 'tests'))).map(id => `${kind}/${id}`))
  const inSource = withTests(join(ROOT, 'code_blocks'))
  assert.ok(inSource.some(b => b.startsWith('services/')) && inSource.some(b => !b.startsWith('services/')), 'the tree has no block tests to leave out')
  assert.deepEqual(withTests(join(out, 'code_blocks')), [])
})
