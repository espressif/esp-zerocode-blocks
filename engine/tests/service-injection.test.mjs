// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A service file may be written from a poisoned web page, so the converter
// must only ever turn it into data. Every field is given payloads written in
// its OWN alphabet (HOSTILE), each of which must validate: a field whose rule
// keeps a payload out proves nothing about how it is emitted. What must hold:
// no payload text outside a string literal, not in a comment either, no
// foreign header read, no symbol the service does not own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const SC = join(ROOT, 'code_blocks/behaviors/service_client')
const NC = join(ROOT, 'code_blocks/behaviors/net_client')
const CC = process.env.CC ?? 'cc'
const CXX = process.env.CXX ?? 'c++'

const MARK = 'zcpwn'
const PAYLOADS = [
  `*/ __attribute__((constructor)) static void ${MARK}_c(void){} /*`,
  `*/int ${MARK}_1;/*`,
  `"); int ${MARK}_q(void){return 0;} static const char *${MARK}_s = ("`,
  `";int ${MARK}_2;"`,
  `x\n#include "${MARK}_inc.h"\n`,
  `\n#define cb ${MARK}_d\n`,
  `x\\\nint ${MARK}_bs;`,
  `??/\nint ${MARK}_tri;`,
  `??=include "${MARK}_inc.h"`,
  `??/";int ${MARK}_tri2;static const char *${MARK}_x = "`,
  `%n%s%x ${MARK}_fmt`,
  `'\\0'};int ${MARK}_c3;//`,
]

const SCHEMA = 'zc-service/1'
const keys = [{ key: 'token', encoding: 'string', required: true, label: 'Token' }, { key: 'region', encoding: 'string', default: 'eu', label: 'Region' }]
function docs() {
  const endpoints = () => ({
    read: {
      description: 'Reads.',
      method: 'GET',
      path: '/things/{name}?page={page}&fmt=json',
      args: { name: { type: 'string', max: 32, description: 'a name' }, page: { type: 'u32' } },
      extract: {
        count: { path: 'data.count', type: 'u32', description: 'n' },
        label: { path: 'items[0].label', type: 'string', max: 16 },
        ratio: { path: 'data.ratio', type: 'float' },
      },
      test: true,
      fixture: { status: 200, body: '{"data":{"count":3}}' },
    },
    send: {
      description: 'Sends.',
      method: 'POST',
      path: '/send',
      args: { text: { type: 'string', max: 100 } },
      body: { text: '{text}' },
      queue: { durable: true },
      fixture: { status: 204 },
    },
  })
  const common = (id, auth) => ({
    schema: SCHEMA,
    id,
    name: 'Rich API',
    description: 'Every field.',
    base_url: 'https://api.example.com/v1',
    auth,
    device_data: { namespace: `zcp_${id}`, keys: structuredClone(keys) },
    headers: { 'X-Client': 'zerocode', Accept: 'application/json' },
    rate_limit: { per_minute: 10 },
    stop_retry_s: 600,
    responses: [
      { status: 429, body: 'slow down', verdict: 'retry', retry_after: { path: 'retry.after' } },
      { status: '5xx', verdict: 'retry', retry_after: 30 },
    ],
    endpoints: endpoints(),
    facts: { delivery: 'Sent once.' },
  })
  return [
    common('rich_h', { type: 'header', name: 'Authorization', value: 'Bearer {token}' }),
    common('rich_q', { type: 'query', name: 'auth', value: 'v {token}' }),
    common('rich_u', { type: 'url_secret', value: '{token}', after: '/hooks/' }),
  ]
}

/** Every place a string sits: [path, kind] with kind 'value' or 'key'. */
function places(v, path = []) {
  const out = []
  if (typeof v === 'string') out.push([path, 'value'])
  else if (Array.isArray(v)) v.forEach((x, i) => out.push(...places(x, [...path, i])))
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.push([[...path, k], 'key'])
      out.push(...places(x, [...path, k]))
    }
  }
  return out
}

function planted(doc, path, kind, payload, embed) {
  const d = structuredClone(doc)
  let o = d
  for (const k of path.slice(0, -1)) o = o[k]
  const last = path.at(-1)
  if (kind === 'value') o[last] = embed ? `${o[last]}${payload}` : payload
  else {
    const renamed = {}
    for (const [k, x] of Object.entries(o)) renamed[k === last ? (embed ? `${k}${payload}` : payload) : k] = x
    if (Array.isArray(o)) return null
    for (const k of Object.keys(o)) delete o[k]
    Object.assign(o, renamed)
  }
  return d
}

/** The source with every string literal emptied, for a lexer-level look at
 *  what is code. Comments stay: they must not carry the payload either. */
function codeOnly(src) {
  let out = ''
  for (let i = 0; i < src.length;) {
    if (src.startsWith('/*', i)) {
      const e = src.indexOf('*/', i + 2)
      out += src.slice(i, e + 2)
      i = e + 2
    } else if (src[i] === '"') {
      let j = i + 1
      while (src[j] !== '"') j += src[j] === '\\' ? 2 : 1
      out += '""'
      i = j + 1
    } else out += src[i++]
  }
  return out
}

function expectedSymbols(svc) {
  const pre = `${eng.serviceSymbolPrefix(svc.id)}`
  const out = [`${pre}init`]
  for (const [n, ep] of Object.entries(svc.endpoints)) {
    out.push(`${pre}${n}`)
    if (ep.queue?.durable) out.push(`${pre}on_${n}`)
  }
  return out.sort()
}

const dir = mkdtempSync(join(tmpdir(), 'zc-svc-inj-'))
writeFileSync(join(dir, `${MARK}_inc.h`), `int ${MARK}_included = 1;\n`)
writeFileSync(join(dir, 'esp_err.h'), '#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n')
const inc = ['-I', join(NC, 'src'), '-I', join(SC, 'src'), '-I', dir]

const proven = new Set()
function proveNothingEscaped(doc, label, isName = false) {
  const svc = eng.readService(doc, { origin: 'product' }).service
  const { header, source } = eng.serviceSources(svc)
  for (const f of [header, source]) {
    assert.ok(!f.content.includes('??'), `${label}: ${f.name} holds a trigraph lead`)
    assert.ok(!/\\\n/.test(f.content), `${label}: ${f.name} holds a line splice`)
    assert.ok(isName || !codeOnly(f.content).includes(MARK), `${label}: ${f.name} carries the payload outside a string literal`)
  }
  // A field no generated file holds leaves them as they were.
  const both = `${header.content}\0${source.content}`
  if (proven.has(both)) return
  proven.add(both)
  const sub = mkdtempSync(join(dir, 'v-'))
  writeFileSync(join(sub, header.name), header.content)
  writeFileSync(join(sub, source.name), source.content)
  writeFileSync(join(sub, 'cxx.cpp'), `#include "${header.name}"\n`)
  const flags = ['-std=gnu11', '-trigraphs', '-Wall', '-Wextra', '-Werror', '-Wno-trigraphs', ...inc, '-I', sub]
  const pre = execFileSync(CC, [...flags, '-E', join(sub, source.name)]).toString()
  assert.ok(!pre.includes(`${MARK}_included`), `${label}: a foreign header was read`)
  const obj = join(sub, 'svc.o')
  execFileSync(CC, [...flags, '-c', join(sub, source.name), '-o', obj], { stdio: 'pipe' })
  execFileSync(CXX, ['-std=gnu++2b', '-Wall', '-Wextra', '-Werror', ...inc, '-I', sub, '-fsyntax-only', join(sub, 'cxx.cpp')], { stdio: 'pipe' })
  const nm = execFileSync('nm', [obj], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
  assert.ok(isName || !nm.includes(MARK), `${label}: a payload symbol was compiled:\n${nm}`)
  const defined = nm.split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 3 && /^[TDBSC]$/.test(p[1])).map((p) => p[2].replace(/^_/, '')).sort()
  assert.deepEqual(defined, expectedSymbols(svc), `${label}: the object defines other external symbols`)
}

test('every rich document is valid and compiles to only its own symbols', () => {
  for (const d of docs()) {
    assert.deepEqual(eng.validateService(d, { origin: 'product' }), [], d.id)
    proveNothingEscaped(d, d.id)
  }
})

/* ── field by field ───────────────────────────────────────────────────── */

const at = (d, path) => path.reduce((o, k) => o[k], d)
const set = (...path) => (d, v) => { at(d, path.slice(0, -1))[path.at(-1)] = v }
const rename = (o, from, to) => {
  const all = Object.entries(o)
  for (const k of Object.keys(o)) delete o[k]
  for (const [k, v] of all) o[k === from ? to : k] = v
}
const read = (d) => d.endpoints.read
const send = (d) => d.endpoints.send

// Sentences a person reads: anything but a comment mark and a backslash.
const PROSE = [`";int ${MARK};"`, `// ${MARK}`, `#define cb ${MARK}`, `??/ ??' ${MARK}`, `???/";int ${MARK};`, `%s%n ${MARK}`, `' + ${MARK}() + '`]
const LINES = [...PROSE, `x\n#include "${MARK}_inc.h"\nint ${MARK};\n`]
// Any printable ASCII.
const PRINTABLE = [`*/int ${MARK};/*`, `";int ${MARK};"`, `\\";int ${MARK};//`, `??/";${MARK}`, `???/";int ${MARK};`, `????/${MARK}`, `\\`.repeat(3) + MARK, `%s%n ${MARK}`, `/*${MARK}`]
// JSON paths: no space, quote or backslash, all else.
const JSON_PATHS = [`a*/int(${MARK});/*`, `*/${MARK}/*`, `a??/;${MARK}`, `//${MARK}`, `#${MARK}`, `%s'${MARK}'`, `a[0].${MARK}*/`]
const URL_PATHS = [`a*/int(${MARK});/*`, `*/x/*${MARK}`, `//${MARK}`, `${MARK}()'+',=;`, `%2a/${MARK}`]
const NAMES = [MARK, `${MARK}_1`, `x_${MARK}`]

/** Every string field of rich_*, by its place with the file's own names as
 *  `*`: the payloads its rule accepts and how one is put there. `name` marks
 *  a field that is an identifier, and so is code by design. */
const HOSTILE = {
  id: { name: true, payloads: [MARK, `${MARK}_1`, `x_${MARK}`], put: (d, v) => { d.id = v; delete d.device_data.namespace } },
  name: { payloads: PROSE, put: set('name') },
  description: { payloads: LINES, put: set('description') },
  base_url: { payloads: ['', ...URL_PATHS.filter((p) => !/[%']/.test(p)), `${MARK}()+,=;`], put: (d, v) => { d.base_url = `https://${MARK}.example.com${v ? `/${v}` : ''}` } },
  'auth.name': { payloads: [MARK, `${MARK}-1`], put: set('auth', 'name') },
  'auth.value': {
    payloads: [`${MARK} {token}`, `${MARK}{token}`, `{${MARK}}`],
    only: (d, v) => d.auth.type !== 'url_secret' || v.startsWith('{'),
    put: (d, v) => { d.auth.value = v; if (v === `{${MARK}}`) d.device_data.keys[0].key = MARK },
  },
  'auth.after': { payloads: [`/${MARK}/`, `//${MARK}//`, `/a/~${MARK}/`], put: set('auth', 'after') },
  'device_data.keys.*.key': { payloads: [MARK, MARK.toUpperCase()], put: (d, v) => { d.device_data.keys[1].key = v } },
  'device_data.keys.*.label': { payloads: PRINTABLE, put: (d, v) => { d.device_data.keys[1].label = v } },
  'device_data.keys.*.default': { payloads: PRINTABLE, put: (d, v) => { d.device_data.keys[1].default = v } },
  'headers.*': { payloads: PRINTABLE, put: set('headers', 'X-Client') },
  'headers.* (key)': { payloads: [MARK, `X-${MARK}-1`], put: (d, v) => rename(d.headers, 'X-Client', v) },
  'responses.*.body': { payloads: PRINTABLE, put: set('responses', 0, 'body') },
  'responses.*.retry_after.path': { payloads: JSON_PATHS, put: set('responses', 0, 'retry_after', 'path') },
  'endpoints.* (key)': { name: true, payloads: NAMES, put: (d, v) => rename(d.endpoints, 'read', v) },
  'endpoints.*.description': { payloads: LINES, put: (d, v) => { read(d).description = v } },
  'endpoints.*.path': {
    payloads: [...URL_PATHS.map((p) => `/${p}/{name}?page={page}`), ...URL_PATHS.map((p) => `/{name}?page={page}&${p}`), `?${MARK}*/={name}&b={page}/*`, `/{name}?page={page}&a??/=${MARK}`, `/{name}?page={page}&a???/=${MARK}`],
    put: (d, v) => { read(d).path = v },
  },
  'endpoints.*.args.* (key)': { name: true, payloads: NAMES, put: (d, v) => { rename(read(d).args, 'name', v); read(d).path = `/things/{${v}}?page={page}` } },
  'endpoints.*.args.*.description': { payloads: PROSE, put: (d, v) => { read(d).args.name.description = v } },
  'endpoints.*.body.* (key)': { payloads: [`*/int ${MARK};/*`, `';${MARK}??/`, `%s ${MARK}`, `/*${MARK}`], put: (d, v) => rename(send(d).body, 'text', v) },
  'endpoints.*.extract.* (key)': { name: true, payloads: NAMES, put: (d, v) => rename(read(d).extract, 'count', v) },
  'endpoints.*.extract.*.path': { payloads: JSON_PATHS, put: (d, v) => { read(d).extract.count.path = v } },
  'endpoints.*.extract.*.description': { payloads: PROSE, put: (d, v) => { read(d).extract.count.description = v } },
  'endpoints.*.fixture.body': { payloads: [...PAYLOADS, ...PRINTABLE, `${'x '.repeat(49)}x";int ${MARK};"`, `${'? '.repeat(49)}???/${MARK}`], put: (d, v) => { read(d).fixture.body = v } },
  'facts.*': { payloads: LINES, put: set('facts', 'delivery') },
  'facts.* (key)': { payloads: NAMES, put: (d, v) => rename(d.facts, 'delivery', v) },
}
/** The rest: a fixed word, one of a set, or what the id alone decides. */
const CLOSED = ['schema', 'auth.type', 'device_data.namespace', 'device_data.keys.*.encoding', 'responses.*.status', 'responses.*.verdict',
  'endpoints.*.method', 'endpoints.*.args.*.type', 'endpoints.*.body.*', 'endpoints.*.extract.*.type']

/** Mappings whose keys are the file's own names. */
const OPEN_KEYS = /^(headers|facts|endpoints|endpoints\.\*\.(args|body|extract))$/
function fieldOf(path, kind) {
  const out = []
  for (const k of path) out.push(typeof k === 'number' || OPEN_KEYS.test(out.join('.')) ? '*' : k)
  const own = OPEN_KEYS.test(out.slice(0, -1).join('.'))
  return { field: out.join('.') + (kind === 'key' ? ' (key)' : ''), schemaKey: kind === 'key' && !own }
}

/** Each payload a field accepts, in every document that has the field. */
function* hostileDocs() {
  for (const [field, { payloads, put, only, name }] of Object.entries(HOSTILE)) {
    for (const payload of payloads) {
      let used = 0
      for (const doc of docs()) {
        if (field === 'auth.name' && doc.auth.name === undefined || field === 'auth.after' && doc.auth.after === undefined) continue
        if (only && !only(doc, payload)) continue
        put(doc, payload)
        used++
        yield { field, payload, doc, name: name === true }
      }
      assert.ok(used > 0, `${field}: no document has it`)
    }
  }
}

test('every string field is either closed to a payload or takes one written for it', () => {
  const seen = new Set()
  for (const doc of docs()) {
    for (const [path, kind] of places(doc)) {
      const { field, schemaKey } = fieldOf(path, kind)
      if (schemaKey || CLOSED.includes(field)) {
        for (const embed of [false, true]) {
          assert.notDeepEqual(eng.validateService(planted(doc, path, kind, MARK, embed), { origin: 'product' }), [], `${path.join('.')} takes ${MARK}`)
        }
        if (!schemaKey) seen.add(field)
        continue
      }
      assert.ok(Object.hasOwn(HOSTILE, field), `${field} is a string field with no payload of its own: add it to HOSTILE`)
      seen.add(field)
    }
  }
  assert.deepEqual([...Object.keys(HOSTILE), ...CLOSED].filter((f) => !seen.has(f)), [], 'no document has these fields')
})

test('a payload in its field\'s own alphabet is data and nothing else', () => {
  const compiled = new Set()
  let n = 0
  for (const { field, payload, doc, name } of hostileDocs()) {
    const label = `${doc.id} ${field} ${JSON.stringify(payload)}`
    assert.deepEqual(eng.validateService(doc, { origin: 'product' }), [], `${label} must validate, or it tests nothing`)
    const { header, source } = eng.serviceSources(eng.readService(doc, { origin: 'product' }).service)
    if (!name) for (const f of [header, source]) assert.ok(!codeOnly(f.content).includes(MARK), `${label}: outside a string literal in ${f.name}`)
    n++
    if (compiled.has(`${field} ${payload}`)) continue
    compiled.add(`${field} ${payload}`)
    proveNothingEscaped(doc, label, name)
  }
  console.log(`${n} documents, ${compiled.size} payloads in ${Object.keys(HOSTILE).length} fields`)
})

test('a tree generated from a file hostile in every field at once carries it in string literals only', async () => {
  const [doc] = docs()
  for (const [field, { payloads, put, name }] of Object.entries(HOSTILE)) {
    if (name || field === 'auth.after' || field === 'auth.value') continue
    put(doc, payloads[0])
  }
  const out = join(dir, 'tree')
  const templatesDir = join(dir, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(templatesDir, 'code_blocks'),
    '--products-out', join(templatesDir, 'product_configurations')], { stdio: 'ignore' })
  const paths = { templatesDir, baseFirmwareDir: join(ROOT, 'base_firmware') }
  await eng.generate(paths, {
    product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services: [doc.id], instances: [{ block: 'behaviors/wifi_station', prefix: 'NET' }] },
    outDir: out, chip: 'esp32c6', board: null, services: [doc],
  })
  let checked = 0
  for (const e of readdirSync(out, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || e.name.endsWith('.csv')) continue
    const text = readFileSync(join(e.parentPath, e.name), 'utf8')
    if (/\.(c|cpp|h)$/.test(e.name)) {
      if (text.includes(MARK)) assert.ok(!codeOnly(text).includes(MARK), `${e.name} carries a payload outside a string literal`)
      checked++
    } else assert.ok(!text.includes(MARK), `${e.name} carries a payload`)
  }
  assert.ok(checked > 10)
})
