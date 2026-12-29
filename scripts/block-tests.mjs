#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// Block tests: what a block's tests/ folder declares, checked and turned into
// firmware trees. The tests themselves run in the emulator, under pytest
// (tests/emu/zc_block_tests.py); scripts/test-block.sh drives all of it.
//
//   node scripts/block-tests.mjs check
//   node scripts/block-tests.mjs plan [--changed-since <ref>] [--chip <chip>] [--lane <i>/<n>] [--out <dir>] [block ...]
//
// A manifest (tests/<setup>.yml, zc-block-test/1) names the product to compose
// around the block; the engine generates it, and the block's test_*.c cases and
// the support code (tests/emu/support/) go where product code goes, in
// components/app_logic/. `check` needs no compiler. `plan` writes one tree per
// manifest and chip, plan.json (what each test needs at run time) and
// builds.tsv (the trees whose build is missing or out of date).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const SCHEMA = 'zc-block-test/1'
export const DEFAULT_CHIP = 'esp32c6'
/** The harness's own tests: a block in every way but where it lives. */
export const SELFTEST = { block: 'selftest', dir: 'tests/emu/selftest' }
const SUPPORT_DIR = 'tests/emu/support'
const MANIFEST_KEYS = ['schema', 'tier', 'chips', 'product', 'parts', 'mocks', 'device_data', 'sources']
// tests/emu/support/zc_<name>_mock.{c,h,cmake}: what a setup's `mocks:` may name.
const MOCKS = ['http']
const SOURCE_NAME = /^test_[a-z0-9_]+\.(c|cpp)$/
// A case's name is typed on the device console, quoted, and matched in Unity's result line.
const CASE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.,-]*$/
// A change under one of these can change any test's firmware or how it is run.
const EVERYTHING = ['engine/', 'base_firmware/', 'tests/emu/', 'scripts/block-tests.mjs', 'scripts/test-block.sh', 'scripts/ci-esp-emu.sh',
  'scripts/assemble_blocks.py', 'pins.env', 'package-lock.json', '.gitlab-ci.yml']

/** Every manifest in the tree: { block, setup, dir, file }, paths relative to the root. */
export function discover(root = ROOT) {
  const found = []
  const add = (block, dir) => {
    if (!existsSync(join(root, dir))) return
    for (const f of readdirSync(join(root, dir)).sort()) {
      if (f.endsWith('.yml')) found.push({ block, setup: f.slice(0, -4), dir, file: join(dir, f) })
    }
  }
  const kinds = join(root, 'code_blocks')
  for (const kind of existsSync(kinds) ? readdirSync(kinds).sort() : []) {
    for (const id of readdirSync(join(kinds, kind), { withFileTypes: true })) {
      if (id.isDirectory()) add(`${kind}/${id.name}`, join('code_blocks', kind, id.name, 'tests'))
    }
  }
  add(SELFTEST.block, SELFTEST.dir)
  return found.sort((a, b) => a.file.localeCompare(b.file))
}

/** The Unity cases a source declares: TEST_CASE("name", "[tags]"). */
export function findCases(text) {
  const cases = []
  for (const m of text.matchAll(/\bTEST_CASE\(\s*"([^"]*)"\s*,\s*"([^"]*)"\s*\)/g)) {
    cases.push({ name: m[1], tags: [...m[2].matchAll(/\[([^\]]+)\]/g)].map(t => t[1]) })
  }
  return cases
}

/** Whether `product` composes `block`, each kind where a product names it. */
export function productNames(product, block) {
  const [kind, id] = block.split('/')
  if (kind === 'services') return (product.services ?? []).includes(id)
  if (kind === 'frameworks') return (product.frameworks ?? []).includes(id)
  if (kind === 'partition-tables') return product.partition_table === id
  if (kind === 'sdkconfig-fragments') return (product.sdkconfig_fragments ?? []).includes(id)
  return (product.instances ?? []).some(i => i?.block === block)
}

/** What is wrong with a manifest, as sentences; `files` is its folder's listing. */
export function checkManifest(doc, { block, files, chips }) {
  const problems = []
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return ['is not a mapping']
  if (doc.schema !== SCHEMA) problems.push(`schema must be ${SCHEMA}`)
  for (const k of Object.keys(doc)) if (!MANIFEST_KEYS.includes(k)) problems.push(`unknown key '${k}'`)
  if (doc.tier !== undefined && doc.tier !== 'hermetic' && doc.tier !== 'live') problems.push("tier must be 'hermetic' or 'live'")
  if (doc.chips !== undefined) {
    if (!Array.isArray(doc.chips) || doc.chips.length === 0) problems.push('chips must be a list of chips')
    else for (const c of doc.chips) if (!chips.includes(c)) problems.push(`chip '${c}' is not in chips.txt`)
  }
  const product = doc.product
  if (product === null || typeof product !== 'object' || Array.isArray(product)) problems.push('product must be a mapping, as in a product.yml')
  else {
    if ('id' in product) problems.push('product.id is the runner\'s to set')
    if (block !== SELFTEST.block && !productNames(product, block)) problems.push(`product does not compose ${block}, the block these tests are for`)
  }
  if (doc.device_data !== undefined) {
    if (doc.device_data === null || typeof doc.device_data !== 'object' || Array.isArray(doc.device_data)) problems.push('device_data must map <namespace>/<key> to an environment variable')
    else for (const [k, v] of Object.entries(doc.device_data)) {
      if (!/^[^/\s]+\/[^/\s]+$/.test(k)) problems.push(`device_data key '${k}' is not <namespace>/<key>`)
      if (typeof v !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(v)) problems.push(`device_data '${k}' must name an environment variable (the value never goes in this file)`)
    }
  }
  if (doc.parts !== undefined) {
    if (doc.parts === null || typeof doc.parts !== 'object' || Array.isArray(doc.parts)) problems.push('parts must map a name to { part, pins }')
    else for (const [name, p] of Object.entries(doc.parts)) {
      if (!/^[a-z][a-z0-9_]*$/.test(name)) problems.push(`part name '${name}' must be lowercase letters, digits and _`)
      if (p === null || typeof p !== 'object' || Array.isArray(p)) { problems.push(`part '${name}' must be { part, pins }`); continue }
      for (const k of Object.keys(p)) if (!['part', 'pins', 'addr'].includes(k)) problems.push(`part '${name}': unknown key '${k}'`)
      if (typeof p.part !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(p.part)) problems.push(`part '${name}': part must be a virtual part's id`)
      const pins = p.pins
      if (pins === null || typeof pins !== 'object' || Array.isArray(pins) || Object.keys(pins).length === 0) problems.push(`part '${name}': pins must map the part's pin names to GPIO numbers`)
      else for (const [pin, gpio] of Object.entries(pins)) if (!Number.isInteger(gpio) || gpio < 0) problems.push(`part '${name}': pin ${pin} must be a GPIO number`)
    }
  }
  if (doc.mocks !== undefined) {
    if (!Array.isArray(doc.mocks) || doc.mocks.length === 0) problems.push(`mocks must be a list from: ${MOCKS.join(', ')}`)
    else for (const k of doc.mocks) if (!MOCKS.includes(k)) problems.push(`mock '${k}' is not one of: ${MOCKS.join(', ')}`)
    if (doc.tier === 'live') problems.push('a live setup reaches the real service: it cannot mock the network')
  }
  if (doc.sources !== undefined) {
    if (!Array.isArray(doc.sources) || doc.sources.length === 0) problems.push('sources must be a list of test_*.c files')
    else for (const s of doc.sources) {
      if (typeof s !== 'string' || !SOURCE_NAME.test(s)) problems.push(`source '${s}' is not named test_<name>.c or .cpp`)
      else if (!files.includes(s)) problems.push(`source '${s}' is not in the tests folder`)
    }
  }
  return problems
}

export const sourcesOf = (doc, files) => doc.sources ?? files.filter(f => SOURCE_NAME.test(f)).sort()

/** The cases of a manifest's sources, and what is wrong with them. A case
 *  tagged [host] is run by a host script only, so one no pytest_*.py names
 *  would never run. */
export function casesOf(sources, read, scripts = []) {
  const cases = [], problems = []
  for (const file of sources) {
    for (const c of findCases(read(file))) {
      if (!CASE_NAME.test(c.name)) problems.push(`${file}: case "${c.name}" may hold letters, digits, spaces and _ . , - only`)
      else if (cases.some(o => o.name === c.name)) problems.push(`${file}: case "${c.name}" is declared twice`)
      else {
        cases.push({ ...c, file })
        if (c.tags.includes('host') && !scripts.some(text => text.includes(`'${c.name}'`) || text.includes(`"${c.name}"`))) {
          problems.push(`${file}: case "${c.name}" is tagged [host] and no pytest_*.py beside it runs it`)
        }
      }
    }
  }
  if (!cases.length && !problems.length) problems.push('its sources declare no TEST_CASE: it would build and run nothing')
  return { cases, problems }
}

/** What no single setup shows: a source none of its folder's setups compiles,
 *  a host test bound to a setup the folder lacks (pytest skips it without a
 *  word), and two setups whose firmware would get the same name. */
export function acrossSetups(loaded, filesIn, read) {
  const problems = []
  const folders = new Map()
  for (const m of loaded) folders.set(m.dir, [...(folders.get(m.dir) ?? []), m])
  for (const [dir, setups] of folders) {
    const files = filesIn(dir)
    if (setups.every(m => m.sources)) {
      for (const f of files) {
        if (SOURCE_NAME.test(f) && !setups.some(m => m.sources.includes(f))) problems.push({ file: join(dir, f), text: 'no setup lists it under sources: it is never compiled' })
      }
    }
    for (const f of files.filter(f => /^pytest_.*\.py$/.test(f))) {
      for (const [, name] of read(join(dir, f)).matchAll(/zc_setup\(\s*['"]([^'"]*)['"]/g)) {
        if (!setups.some(m => m.setup === name)) problems.push({ file: join(dir, f), text: `zc_setup('${name}') names no setup of this folder (${setups.map(m => m.setup).join(', ')})` })
      }
    }
  }
  const named = new Map()
  for (const m of loaded) {
    if (!m.product) continue
    if (named.has(m.product.id)) problems.push({ file: m.file, text: `its firmware would be named like that of ${named.get(m.product.id)}: rename one of the two setups` })
    else named.set(m.product.id, m.file)
  }
  return problems
}

/** What a diff reaches: every test (`all`), and the blocks whose folder changed. */
export function affected(changedFiles) {
  const touched = new Set()
  let all = false
  for (const f of changedFiles) {
    if (EVERYTHING.some(p => f === p || f.startsWith(p))) all = true
    const m = /^code_blocks\/([^/]+)\/([^/]+)\//.exec(f)
    if (m) touched.add(`${m[1]}/${m[2]}`)
    if (f.startsWith('tests/emu/')) touched.add(SELFTEST.block)
  }
  return { all, touched }
}

/** Whether a test runs for a diff. A hermetic one runs when anything it is
 *  built from changed; a live one only when its own block did. */
export function selectedBy({ all, touched }, { block, tier, uses }) {
  if (touched.has(block)) return true
  if (tier === 'live') return false
  return all || uses.some(b => touched.has(b))
}

/** `2/3` is the second of three lanes: each takes every third firmware of
 *  what a run selects, so parallel jobs given the same diff share it out. */
export function parseLane(text) {
  const m = /^(\d+)\/(\d+)$/.exec(text)
  const lane = m && { index: Number(m[1]), total: Number(m[2]) }
  return lane && lane.index >= 1 && lane.index <= lane.total ? lane : null
}

/** The blocks a product is built from, as folder ids under code_blocks/. */
export function usesOf(product, generatedBlocks) {
  return [...new Set([
    ...generatedBlocks,
    ...(product.frameworks ?? []).map(f => `frameworks/${f}`),
    ...(product.services ?? []).map(s => `services/${s}`),
    ...(product.sdkconfig_fragments ?? []).map(s => `sdkconfig-fragments/${s}`),
    ...(product.partition_table ? [`partition-tables/${product.partition_table}`] : []),
  ])].sort()
}

function changedSince(ref) {
  try {
    // A moved file counts for the block it left as well.
    return execFileSync('git', ['diff', '--name-only', '--no-renames', `${ref}...HEAD`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean)
  } catch {
    return null
  }
}

const chipList = () => readFileSync(join(ROOT, 'chips.txt'), 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))

function load(m, chips) {
  const files = readdirSync(join(ROOT, m.dir))
  let doc
  try {
    doc = parse(readFileSync(join(ROOT, m.file), 'utf8'))
  } catch (e) {
    return { ...m, problems: [`cannot be read: ${e.message}`] }
  }
  const problems = checkManifest(doc, { block: m.block, files, chips })
  if (problems.length) return { ...m, problems }
  const sources = sourcesOf(doc, files)
  const read = f => readFileSync(join(ROOT, m.dir, f), 'utf8')
  const { cases, problems: caseProblems } = casesOf(sources, read, files.filter(f => /^pytest_.*\.py$/.test(f)).map(read))
  const slug = `${m.block.replace(/[^a-z0-9]+/g, '-')}-${m.setup.replace(/[^a-z0-9]+/g, '-')}`
  const product = { name: `Test ${slug}`, description: 'A block test firmware.', keywords: [], frameworks: [], instances: [], ...doc.product, id: `zct-${slug}` }
  return { ...m, doc, product, sources, cases, tier: doc.tier ?? 'hermetic', chips: doc.chips ?? [DEFAULT_CHIP], problems: caseProblems }
}

async function engine() {
  const eng = await import(join(ROOT, 'engine/dist/index.js'))
  const asm = join(mkdtempSync(join(tmpdir(), 'zc-asm-')), 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(asm, 'code_blocks'), '--products-out', join(asm, 'product_configurations')], { stdio: ['ignore', 'ignore', 'inherit'] })
  const paths = { templatesDir: asm, baseFirmwareDir: join(ROOT, 'base_firmware') }
  const blockMap = new Map((await eng.listAllBlocks(paths)).map(b => [b.id, b.block]))
  const baseDefaults = await eng.loadBaseDefaults(paths.baseFirmwareDir)
  return { eng, paths, validate: product => eng.validateProduct(product, blockMap, { board: null, baseDefaults }).errors.map(e => e.message) }
}

/** The test sources and the support code, put where product code goes. */
function inject(tree, m) {
  const logic = join(tree, 'components/app_logic')
  const put = (from, to) => {
    if (existsSync(to)) throw new Error(`${relative(tree, to)} is already in the generated tree`)
    cpSync(from, to)
  }
  for (const s of m.sources) put(join(ROOT, m.dir, s), join(logic, s))
  put(join(ROOT, SUPPORT_DIR, 'zc_test.cpp'), join(logic, 'zc_test.cpp'))
  put(join(ROOT, SUPPORT_DIR, 'zc_test.h'), join(logic, 'include/zc_test.h'))
  cpSync(join(ROOT, SUPPORT_DIR, 'app_logic.cpp'), join(logic, 'app_logic.cpp'))
  put(join(ROOT, SUPPORT_DIR, 'product.cmake'), join(logic, 'product.cmake'))
  for (const mock of m.doc.mocks ?? []) {
    const file = ext => join(ROOT, SUPPORT_DIR, `zc_${mock}_mock.${ext}`)
    put(file('c'), join(logic, `zc_${mock}_mock.c`))
    put(file('h'), join(logic, `include/zc_${mock}_mock.h`))
    appendFileSync(join(logic, 'product.cmake'), readFileSync(file('cmake'), 'utf8'))
  }
}

function filesOf(dir, skip = []) {
  const out = []
  const walk = d => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name)
      if (d === dir && skip.includes(e.name)) continue
      if (e.isDirectory()) walk(p)
      else out.push(relative(dir, p))
    }
  }
  walk(dir)
  return out
}

function treeHash(dir) {
  const h = createHash('sha256')
  for (const f of filesOf(dir)) h.update(f).update('\0').update(readFileSync(join(dir, f))).update('\0')
  return h.digest('hex').slice(0, 16)
}

// What a build leaves in a tree, kept so the next build is incremental.
const BUILD_STATE = ['build', 'sdkconfig', 'sdkconfig.old', 'managed_components', 'dependencies.lock']

/** Makes `to` hold the files of `from`, touching only what differs. A changed
 *  sdkconfig.defaults drops the resolved sdkconfig and the build with it: IDF
 *  reads the defaults only when there is no sdkconfig. */
function syncTree(from, to) {
  mkdirSync(to, { recursive: true })
  const want = filesOf(from)
  for (const f of want) {
    const src = readFileSync(join(from, f))
    if (existsSync(join(to, f)) && src.equals(readFileSync(join(to, f)))) continue
    mkdirSync(dirname(join(to, f)), { recursive: true })
    copyFileSync(join(from, f), join(to, f))
    if (f === 'sdkconfig.defaults') for (const stale of ['sdkconfig', 'build']) rmSync(join(to, stale), { recursive: true, force: true })
  }
  for (const f of filesOf(to, BUILD_STATE)) if (!want.includes(f)) rmSync(join(to, f))
}

const builtHash = tree => {
  try { return readFileSync(join(tree, 'build/.zc-built'), 'utf8').trim() } catch { return '' }
}

/** Where the fctry partition is, from the tree's partition table. */
function fctryOf(tree) {
  const file = join(tree, 'partitions.csv')
  if (!existsSync(file)) return null
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const cols = line.split(',').map(c => c.trim())
    if (cols[0] === 'fctry' && cols[3] && cols[4]) return { offset: Number(cols[3]), size: Number(cols[4]) }
  }
  return null
}

function report(loaded) {
  let bad = 0
  for (const m of loaded) for (const p of m.problems) { console.error(`ERROR [${m.file}] ${p}`); bad++ }
  const across = acrossSetups(loaded, dir => readdirSync(join(ROOT, dir)), file => readFileSync(join(ROOT, file), 'utf8'))
  for (const p of across) { console.error(`ERROR [${p.file}] ${p.text}`); bad++ }
  return bad
}

async function check() {
  const chips = chipList()
  const loaded = discover().map(m => load(m, chips))
  const { validate } = await engine()
  for (const m of loaded) if (m.product) m.problems.push(...validate(m.product))
  const bad = report(loaded)
  console.log(`Block tests: ${loaded.length} manifests, ${loaded.reduce((n, m) => n + (m.cases?.length ?? 0), 0)} cases — ${bad} errors`)
  if (bad) process.exit(1)
}

async function plan(args) {
  const flag = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const since = flag('--changed-since'), onlyChip = flag('--chip')
  const out = join(ROOT, flag('--out') ?? '_generated/block-tests')
  const named = args.filter((a, i) => !a.startsWith('--') && !['--changed-since', '--chip', '--lane', '--out'].includes(args[i - 1]))
  const lane = args.includes('--lane') ? parseLane(flag('--lane') ?? '') : { index: 1, total: 1 }
  if (!lane) { console.error(`ERROR --lane takes <i>/<n> with 1 <= i <= n, not '${flag('--lane')}'`); process.exit(2) }
  const chips = chipList()
  const loaded = discover().map(m => load(m, chips))
  for (const b of named) if (!loaded.some(m => m.block === b)) { console.error(`ERROR no tests for '${b}'`); process.exit(2) }
  if (report(loaded)) process.exit(1)

  const { eng, paths } = await engine()
  let diff = null
  if (since) {
    const changed = changedSince(since)
    // A base that cannot be diffed is not "nothing changed": run everything.
    if (changed === null) console.error(`cannot diff against '${since}': every test is selected`)
    else diff = affected(changed)
  }
  mkdirSync(join(out, 'builds'), { recursive: true })
  const entries = [], builds = new Map()
  let selected = 0
  for (const m of loaded) {
    if (named.length && !named.includes(m.block)) continue
    for (const chip of m.chips) {
      if (onlyChip && chip !== onlyChip) continue
      const tmp = mkdtempSync(join(out, 'builds', '.new-'))
      const slug = m.product.id.slice('zct-'.length)
      const tree = join(out, 'builds', `${slug}-${chip}`)
      try {
        const result = await eng.generate(paths, { product: m.product, outDir: tmp, chip, board: null })
        const uses = usesOf(m.product, result.blocks)
        if (diff && !selectedBy(diff, { block: m.block, tier: m.tier, uses })) continue
        if (selected++ % lane.total !== lane.index - 1) continue
        inject(tmp, m)
        const hash = treeHash(tmp)
        syncTree(tmp, tree)
        const rel = relative(ROOT, tree)
        const image = join(rel, 'build/merged_flash.bin')
        if (builtHash(tree) !== hash) builds.set(rel, { chip, hash })
        const wanted = Object.keys(m.doc.device_data ?? {})
        const declared = result.deviceData.map(r => `${r.namespace}/${r.key}`)
        for (const k of wanted) if (!declared.includes(k)) throw new Error(`device_data '${k}' is not a key this product declares (${declared.join(', ') || 'it declares none'})`)
        entries.push({
          id: `${m.block}[${m.setup}-${chip}]`, block: m.block, setup: m.setup, chip, tier: m.tier,
          dir: m.dir, manifest: m.file, tree: rel, image,
          cases: m.cases, uses,
          parts: m.doc.parts ?? {},
          deviceData: m.doc.device_data ?? {},
          deviceDataRows: result.deviceData.filter(r => wanted.includes(`${r.namespace}/${r.key}`)).map(({ namespace, key, type, encoding }) => ({ namespace, key, type, encoding })),
          fctry: wanted.length ? fctryOf(tree) : null,
        })
      } catch (e) {
        console.error(`ERROR [${m.file}] ${chip}: ${e.message}`)
        process.exit(1)
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    }
  }
  writeFileSync(join(out, 'plan.json'), JSON.stringify({ entries }, null, 2) + '\n')
  writeFileSync(join(out, 'builds.tsv'), [...builds].map(([tree, b]) => `${tree}\t${b.chip}\t${b.hash}\n`).join(''))
  writeFileSync(join(out, 'paths.txt'), [...new Set(entries.map(e => e.dir))].map(d => `${d}\n`).join(''))
  const share = lane.total > 1 ? ` of ${selected} (lane ${lane.index}/${lane.total})` : ''
  console.log(`Block tests: ${entries.length} to run${share}, ${builds.size} to build`)
  for (const e of entries) console.log(`  ${e.id}  ${e.tier}  ${e.cases.length} cases`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2)
  if (cmd === 'check') await check()
  else if (cmd === 'plan') await plan(args)
  else {
    console.error('usage: block-tests.mjs check | plan [--changed-since <ref>] [--chip <chip>] [--lane <i>/<n>] [--out <dir>] [block ...]')
    process.exit(2)
  }
}
