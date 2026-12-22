// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// The validator reads documents an agent writes, so it must answer whatever a
// parser makes of them with problems, never by throwing, and never look a
// name from it up on a prototype. A seeded walk replaces nodes of a sound
// document with adversarial values: whatever the validator passes must
// generate, and whatever generate() refuses it refuses in words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const { validateService, serviceSources, validateProduct, INTERNAL } = eng

function sound() {
  return {
    schema: 'zc-service/1',
    id: 'fz',
    name: 'Fuzz',
    description: 'A test service.',
    base_url: 'https://api.example.com/v1',
    auth: { type: 'header', name: 'Authorization', value: 'Bearer {token}' },
    device_data: { namespace: 'zcp_fz', keys: [{ key: 'token', encoding: 'string', required: true }] },
    headers: { Accept: 'application/json' },
    rate_limit: { per_minute: 10 },
    responses: [{ status: 429, verdict: 'retry', retry_after: { path: 'retry' } }],
    endpoints: {
      read: {
        method: 'GET',
        path: '/things/{name}',
        args: { name: { type: 'string', max: 32 } },
        extract: { count: { path: 'data.count', type: 'u32' }, ratio: { path: 'r', type: 'float' } },
        test: true,
        fixture: { status: 200, body: '{}' },
      },
      send: { method: 'POST', path: '/send', args: { t: { type: 'string', max: 10 } }, body: { t: '{t}' }, queue: { durable: true } },
    },
    facts: { a: 'One sentence.' },
  }
}

function rng(seed) {
  let x = seed >>> 0 || 1
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 4294967296
  }
}

const NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'type', 'path', 'max', 'default', 'per_minute', 'u32', 'string', '']

/** What is not plain data, or not a finite tree of it: a YAML timestamp, an
 *  alias to what holds it, a document too deep or too wide. */
const FOREIGN = {
  function: () => () => {},
  date: () => new Date(0),
  cycle: () => { const o = { a: { b: [] } }; o.a.b.push(o); return o },
  'cyclic list': () => { const l = []; l.push(l); return l },
  deep: () => { let o = {}; for (let i = 0; i < 20000; i++) o = { o }; return o },
  wide: () => Object.fromEntries(Array.from({ length: 60000 }, (_, i) => [`k${i}`, i])),
}

function value(r, depth = 0) {
  const pick = (a) => a[Math.floor(r() * a.length)]
  switch (Math.floor(r() * (depth > 2 ? 9 : 11))) {
    case 0: return null
    case 1: return undefined
    case 2: return pick([true, false])
    case 3: return pick([0, -1, 1, 255, 256, 65536, 2 ** 32, 2 ** 53, -(2 ** 63), 1e300, -1e300, 1e-50, 0.5, NaN, Infinity, -Infinity, -0])
    case 4: return pick(['', ' ', 'x', 'GET', 'string', 'u8', '{token}', '{x}', '%E0%A4%A', '\u0000', '\u0085', '\ud800', '*/', '"', '\\', 'a'.repeat(5000), 'toString', '__proto__', 'https://', 'https://api.example.com', 'http://x'])
    case 5: return pick(NAMES)
    case 6: return pick(Object.values(FOREIGN))()
    case 7: return JSON.parse(`{"__proto__": ${Math.floor(r() * 9)}}`)
    case 8: return pick([Object.create(null), [], [1], ['x'], [null]])
    case 9: {
      const a = []
      for (let i = Math.floor(r() * 4); i > 0; i--) a.push(value(r, depth + 1))
      return a
    }
    default: {
      const o = {}
      for (let i = Math.floor(r() * 4); i > 0; i--) Object.defineProperty(o, pick(NAMES) || 'k', { value: value(r, depth + 1), enumerable: true, configurable: true, writable: true })
      return o
    }
  }
}

/** Every [parent, key] in a document, the root's own included. */
function slots(v, out = [], seen = new Set()) {
  if (v && typeof v === 'object' && !seen.has(v) && [Object.prototype, Array.prototype].includes(Object.getPrototypeOf(v))) {
    seen.add(v)
    for (const k of Object.keys(v).slice(0, 100)) {
      out.push([v, k])
      if (out.length < 2000) slots(v[k], out, seen)
    }
  }
  return out
}

/** `doc` with one to three of its nodes replaced. */
function mangled(r, doc) {
  const root = { doc }
  for (let n = 1 + Math.floor(r() * 3); n > 0; n--) {
    const all = slots(root).filter(([p]) => p !== root || r() < 0.05)
    if (all.length === 0) break
    const [parent, key] = all[Math.floor(r() * all.length)]
    Object.defineProperty(parent, key, { value: value(r), enumerable: true, configurable: true, writable: true })
  }
  return root.doc
}

function check(doc, label) {
  let problems
  assert.doesNotThrow(() => { problems = validateService(doc, { origin: 'product' }) }, label)
  assert.ok(Array.isArray(problems) && problems.every((p) => typeof p === 'string'), label)
  const internal = problems.find((p) => p.startsWith(INTERNAL))
  assert.equal(internal, undefined, `${label}: ${internal}`)
  if (problems.length === 0) assert.doesNotThrow(() => serviceSources(eng.readService(doc, { origin: 'product' }).service), label)
  return problems
}

test('the reported inputs are answered with problems, not exceptions', () => {
  const cases = [
    (d) => { d.endpoints.read.extract.x = { path: 'a' } },
    (d) => { d.endpoints.read.extract.x = { path: 'a', type: 'toString' } },
    (d) => { d.base_url = 'https://good.com/%E0%A4%A/' },
    (d) => { d.rate_limit = { constructor: 5 } },
    (d) => { d.rate_limit = JSON.parse('{"__proto__": 5}') },
    (d) => { d.device_data = null },
    (d) => { d.device_data.keys = { length: 2 } },
    (d) => { d.endpoints.read.path = '/{constructor}' },
    (d) => { d.endpoints.read.args = JSON.parse('{"__proto__": {"type": "string", "max": 3}}') },
  ]
  for (const [i, mutate] of cases.entries()) {
    const d = sound()
    mutate(d)
    const problems = check(d, `case ${i}`)
    assert.ok(problems.length > 0, `case ${i} validated`)
  }
})

test('random replacements anywhere in a document never throw or reach a prototype', () => {
  const r = rng(0x5eed)
  let valid = 0
  for (let i = 0; i < 4000; i++) {
    if (check(mangled(r, sound()), `iteration ${i}`).length === 0) valid++
  }
  assert.ok(valid > 0, 'no replacement left a valid document, so nothing was converted')
})

/* ── the same through a product ──────────────────────────────────────── */

const templatesDir = join(mkdtempSync(join(tmpdir(), 'zc-fuzz-asm-')), 'templates')
execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(templatesDir, 'code_blocks'),
  '--products-out', join(templatesDir, 'product_configurations')], { stdio: 'ignore' })
const paths = { templatesDir, baseFirmwareDir: join(ROOT, 'base_firmware') }
const blockMap = new Map((await eng.listAllBlocks(paths)).map((b) => [b.id, b.block]))
const baseDefaults = await eng.loadBaseDefaults(paths.baseFirmwareDir)
const trees = mkdtempSync(join(tmpdir(), 'zc-fuzz-tree-'))
const product = () => ({
  id: 'p', name: 'p', description: 'p', keywords: ['k'], frameworks: ['mqtt'], services: ['fz'], exclude: ['behaviors/console_diagnostics'],
  partition_table: '4mb', sdkconfig_fragments: ['no_app_logs'], extra_sdkconfig: { CONFIG_X: 'y' },
  instances: [{ block: 'behaviors/wifi_station', prefix: 'WIFI', cfg: {} }, { block: 'drivers/relay', prefix: 'APP', cfg: { gpio: 7, active_level: 1, param_id: 'APP_DRIVER_PARAM_POWER' } }],
})

/** Both composers on one input: the validator never throws, generate()
 *  accepts what the validator does, and refuses with a sentence. */
let n = 0
async function both(p, services, label, always = false) {
  let v
  assert.doesNotThrow(() => { v = validateProduct(p, blockMap, { baseDefaults, services }) }, label)
  assert.ok(v.errors.every((e) => typeof e.message === 'string'), label)
  const passed = v.errors.length === 0
  if (!passed && !always) return false
  const e = await eng.generate(paths, { product: p, services, outDir: join(trees, `t${n++ % 4}`), chip: 'esp32c6', board: null }).then(() => null, (x) => x)
  if (passed) assert.equal(e, null, `${label}: the validator passed what generate() refused: ${e?.stack}`)
  if (e) assert.equal(e.constructor, Error, `${label}: generate() broke instead of refusing: ${e.stack}`)
  return passed
}

test('a document that is not a tree of plain data is refused in words by every entry', async () => {
  assert.ok(await both(product(), [sound()], 'the sound product'))
  for (const [name, make] of Object.entries(FOREIGN)) {
    assert.ok(validateService(make(), { origin: 'product' }).length > 0, name)
    for (const at of ['id', 'responses', 'endpoints', 'facts', 'description']) {
      const d = sound()
      d[at] = make()
      assert.ok(check(d, `${name} as ${at}`).length > 0, `${name} as ${at} validated`)
      assert.equal(await both(product(), [d], `${name} as ${at}`, true), false)
      assert.throws(() => eng.serviceBlockOf(d, { origin: 'product' }, 'x'), /is not a valid service file/)
    }
    assert.equal(await both(product(), make(), `${name} as services`, true), false, name)
    assert.equal(await both(product(), [make()], `${name} as a service`, true), false, name)
    assert.equal(await both(make(), [sound()], `${name} as the product`, true), false, name)
    for (const at of ['instances', 'frameworks', 'services', 'extra_sdkconfig', 'id']) {
      const p = product()
      p[at] = make()
      assert.equal(await both(p, [sound()], `${name} as product.${at}`, true), false, `${name} as product.${at}`)
    }
  }
  for (const given of ['a service', { id: 'x' }, 7, [null], [7], [[]]]) assert.equal(await both(product(), given, JSON.stringify(given), true), false)
  for (const inst of [null, 7, 'x', [], {}, { block: 'drivers/relay' }, { block: 'drivers/relay', prefix: 'A', cfg: 7 }]) {
    assert.equal(await both({ ...product(), instances: [...product().instances, inst] }, [sound()], JSON.stringify(inst), true), false, JSON.stringify(inst))
  }
})

test('random replacements anywhere in a product or its services never break either composer', async () => {
  const r = rng(0xfeed)
  let valid = 0
  for (let i = 0; i < 1500; i++) {
    const inProduct = r() < 0.6
    const p = inProduct ? mangled(r, product()) : product()
    const services = inProduct && r() < 0.8 ? [sound()] : mangled(r, [sound()])
    if (await both(p, services, `iteration ${i}`, i % 5 === 0)) valid++
  }
  assert.ok(valid > 20, `only ${valid} products were generated`)
})
