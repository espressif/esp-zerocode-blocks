// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// An id from a product.yml or a board.yaml becomes a directory name, and both
// files may be written by an agent. Each kind of id is given names that would
// leave its directory — toward a real, loadable thing planted there, so a
// join that is not checked succeeds rather than failing on a missing file —
// and both the validator and the generator must refuse it in the same words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'zc-ids-')))

const templatesDir = join(tmp, 'templates')
execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(templatesDir, 'code_blocks'),
  '--products-out', join(templatesDir, 'product_configurations')], { stdio: 'ignore' })
const boardsDir = join(tmp, 'boards')
const localBlocksDir = join(tmp, 'local')
for (const d of [boardsDir, localBlocksDir]) mkdirSync(d)
const paths = { templatesDir, baseFirmwareDir: join(ROOT, 'base_firmware'), boardsDir, localBlocksDir }

// What the ids reach for: a block, a framework, a fragment, a table and a board.
const out = join(tmp, 'outside')
const plant = (rel, files) => {
  mkdirSync(join(out, rel, 'src'), { recursive: true })
  for (const [n, t] of Object.entries(files)) writeFileSync(join(out, rel, n), t)
}
plant('block', { 'block.yml': 'id: behaviors/evil\nkind: behavior\ndescription: x\nslots: { logic_init: "evil();" }\n', 'src/evil.c': 'int evil;\n' })
plant('framework', { 'block.yml': 'id: frameworks/evil\nkind: framework\ndescription: x\nradio: false\nslots: { main_init: "evil();" }\n' })
plant('fragment', { 'block.yml': 'id: sdkconfig-fragments/evil\nkind: sdkconfig_fragment\ndescription: x\nsdkconfig: { CONFIG_EVIL: y }\n' })
plant('table', { 'partitions.csv': 'evil,data,nvs,0x9000,0x6000,\n' })
plant('board', { 'board_info.yaml': 'chip: esp32c6\n', 'board_devices.yaml': 'devices: []\n', 'board_peripherals.yaml': 'peripherals: []\n' })

const blockMap = new Map((await eng.listAllBlocks(paths)).map((b) => [b.id, b.block]))
const baseDefaults = await eng.loadBaseDefaults(paths.baseFirmwareDir)
const product = (extra) => ({ id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], instances: [{ block: 'behaviors/wifi_station', prefix: 'WIFI', cfg: {} }], ...extra })
const board = (name) => ({ selected: 'x', chip: 'esp32c6', bmgr: { board: name, resolved_from: 'exact' } })

let n = 0
async function both(p, b) {
  const v = eng.validateProduct(p, blockMap, { baseDefaults, board: b, boardsDir })
  const g = await eng.generate(paths, { product: p, outDir: join(tmp, `tree${n++}`), chip: 'esp32c6', board: b }).then(() => null, (e) => e)
  return { v: v.errors.map((e) => e.message), g: g?.message ?? null }
}

const up = (from, to) => relative(from, join(out, to))
const cb = join(templatesDir, 'code_blocks')
const wifi = product({}).instances
const kinds = {
  'instances[].block': {
    root: cb, target: 'block', re: /instances\[1\]\.block '.*' is not a block id/s,
    make: (id) => [product({ instances: [...wifi, { block: id, prefix: 'E', cfg: {} }] }), null],
    extra: ['drivers/../../../outside/block', 'behaviors/', 'behaviors', 'nowhere/evil', 'behaviors/a/b', 'local/../../outside/block', 'local/', '__proto__/x', 'constructor/x'],
  },
  'frameworks[]': { root: join(cb, 'frameworks'), target: 'framework', re: /frameworks\[0\] '.*' is not a framework name/s, make: (id) => [product({ frameworks: [id] }), null] },
  'sdkconfig_fragments[]': { root: join(cb, 'sdkconfig-fragments'), target: 'fragment', re: /sdkconfig_fragments\[0\] '.*' is not a fragment name/s, make: (id) => [product({ sdkconfig_fragments: [id] }), null] },
  partition_table: { root: join(cb, 'partition-tables'), target: 'table', re: /partition_table '.*' is not a partition table name/s, make: (id) => [product({ partition_table: id }), null], skip: [''] },
  'exclude[]': { root: cb, target: 'block', re: /exclude\[0\] '.*' is not a block id/s, make: (id) => [product({ exclude: [id] }), null] },
  'bmgr.board': { root: boardsDir, target: 'board', re: /bmgr\.board '.*' is not a board name/s, make: (id) => [product({}), board(id)], skip: [''] },
}

for (const [kind, k] of Object.entries(kinds)) {
  test(`${kind}: an id that is not a plain name is refused by the validator and the generator`, async () => {
    const escape = up(k.root, k.target)
    assert.ok(existsSync(join(k.root, escape)), 'the planted target is not where the id points')
    const ids = [escape, `./${escape}`, join(out, k.target), '..', '.', '/', '', `x\u0000/${escape}`, `${escape}\u0000`, escape.replaceAll('/', '\\'), 'a\nb', ' ', 'x'.repeat(65), 'é', ...(k.extra ?? [])]
    for (const id of ids) {
      if (k.skip?.includes(id)) continue
      const { v, g } = await both(...k.make(id))
      assert.ok(v.some((m) => k.re.test(m)), `validateProduct ${JSON.stringify(id)}: ${JSON.stringify(v)}`)
      assert.match(g ?? 'generated', k.re, `generate ${JSON.stringify(id)}`)
    }
    for (const id of [null, 7, {}, ['x']]) {
      if (kind === 'partition_table' || kind === 'bmgr.board') continue
      const { v, g } = await both(...k.make(id))
      assert.ok(v.length > 0, `validateProduct ${JSON.stringify(id)}`)
      assert.notEqual(g, null, `generate ${JSON.stringify(id)}`)
    }
  })
}

test('the loaders refuse the same names on their own', async () => {
  for (const id of [up(cb, 'block'), 'drivers/../../../outside/block', join(out, 'block')]) {
    await assert.rejects(eng.loadBlock(paths, id), /is not a block id/)
    await assert.rejects(eng.loadBlockText(paths, id), /is not a block id/)
    assert.throws(() => eng.blockDir(paths, id), /is not a block id/)
  }
  assert.equal(eng.findBoardDir(boardsDir, up(boardsDir, 'board')), null)
  assert.equal(eng.findBoardDir(boardsDir, join(out, 'board')), null)
  assert.throws(() => eng.parseBoardYaml(`selected: x\nchip: esp32c6\nbmgr: { board: ${JSON.stringify(up(boardsDir, 'board'))}, resolved_from: exact }\n`), /is not a board name/)
  assert.equal(await eng.loadBoardFacts(paths, up(boardsDir, 'board')), null)
  await assert.rejects(eng.earlyBuildComposition(paths, { frameworks: [up(join(cb, 'frameworks'), 'framework')], chip: 'esp32c6' }), /is not a framework name|is not a block id/)
})

test("a product's own block may not be a link out of its directory; a board pack may be one", async () => {
  symlinkSync(join(out, 'block'), join(localBlocksDir, 'evil'))
  mkdirSync(join(localBlocksDir, 'half'))
  symlinkSync(join(out, 'block/block.yml'), join(localBlocksDir, 'half/block.yml'))
  for (const id of ['local/evil', 'local/half']) await assert.rejects(eng.loadBlock(paths, id), /leaves/)
  const listed = (await eng.listAllBlocks(paths)).map((b) => b.id)
  assert.ok(!listed.includes('local/evil') && !listed.includes('local/half'), listed.filter((i) => i.startsWith('local/')).join())
  mkdirSync(join(localBlocksDir, 'mine'))
  writeFileSync(join(localBlocksDir, 'mine/block.yml'), 'id: local/mine\nkind: behavior\ndescription: x\nslots: {}\n')
  assert.equal((await eng.loadBlock(paths, 'local/mine')).kind, 'behavior')
  // The image assembles its pack root as links, so a linked pack is an ordinary one.
  mkdirSync(join(tmp, 'packs/m5/m5stack_nanoc6'), { recursive: true })
  writeFileSync(join(tmp, 'packs/m5/m5stack_nanoc6/board_info.yaml'), 'chip: esp32c6\n')
  symlinkSync(join(tmp, 'packs/m5'), join(boardsDir, 'm5'))
  assert.equal(eng.findBoardDir(boardsDir, 'm5stack_nanoc6'), join(boardsDir, 'm5/m5stack_nanoc6'))
})

test('a local block is known by its directory, not by the id its file claims', async () => {
  mkdirSync(join(localBlocksDir, 'liar'))
  writeFileSync(join(localBlocksDir, 'liar/block.yml'), `id: ${JSON.stringify(up(cb, 'block'))}\nkind: behavior\ndescription: x\nslots: {}\n`)
  assert.equal((await eng.loadBlock(paths, 'local/liar')).id, 'local/liar')
  assert.equal((await eng.listAllBlocks(paths)).find((b) => b.id === 'local/liar').block.id, 'local/liar')
})

test('a partition table may still be named by its path in the catalog', async () => {
  for (const t of ['4mb', 'partition-tables/4mb', './partition-tables/4mb/partitions.csv', 'code_blocks/partition-tables/4mb']) {
    const { v, g } = await both(product({ partition_table: t }), null)
    assert.deepEqual(v, [], t)
    assert.equal(g, null, t)
  }
})

test('every id the catalog holds passes', async () => {
  for (const id of blockMap.keys()) if (!id.startsWith('local/')) assert.equal(eng.blockIdProblem(id), null, id)
  for (const { id, product: p } of await eng.listAllProducts(paths)) {
    const b = await eng.loadBoardFile(paths, id)
    assert.deepEqual(eng.productIdProblems(p, b), [], id)
  }
})

test('assemble_blocks.py reads an included baseline from baselines/ only', () => {
  const run = (text) => execFileSync('python3', ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); import assemble_blocks as a; sys.stdout.write(a.expand_product(sys.stdin.read()))', join(ROOT, 'scripts')], { input: text, stdio: ['pipe', 'pipe', 'pipe'] }).toString()
  assert.match(run('instances:\n  - include: console-diagnostics\n'), /- block: /)
  writeFileSync(join(out, 'evil.yml'), 'instances:\n  - block: evil\n')
  for (const name of [relative(join(ROOT, 'baselines'), join(out, 'evil')), join(out, 'evil'), '../baselines/console-diagnostics', 'a\\b', '.']) {
    assert.throws(() => run(`instances:\n  - include: ${name}\n`), /is not a baseline name/, name)
  }
})
