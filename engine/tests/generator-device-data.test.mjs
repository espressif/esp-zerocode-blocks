// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Blocks declare the device data their firmware reads (`device_data:`), and
 * the generator writes the product's `device_data.csv` from them — the file
 * the platform turns into its flash form. Checked with product-local blocks,
 * so the rules hold whatever the catalog declares.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

function setup(t, localBlocks = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zc-devdata-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tpl = join(root, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const local = join(root, 'local')
  for (const [name, block] of Object.entries(localBlocks)) {
    mkdirSync(join(local, name), { recursive: true })
    writeFileSync(join(local, name, 'block.yml'),
      stringify({ id: `local/${name}`, kind: 'behavior', description: name, ...block }))
  }
  const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware'), localBlocksDir: local }
  let n = 0
  const gen = async (product, outDir = join(root, `out-${n++}`), deviceData, chip = 'esp32c6') => {
    const result = await eng.generate(paths, { product, board: null, outDir, chip, ...(deviceData ? { deviceData } : {}) })
    return { result, outDir }
  }
  const validate = async (product) => {
    const blocks = new Map((await eng.listAllBlocks(paths)).map((b) => [b.id, b.block]))
    return eng.validateProduct(product, blocks)
  }
  const catalog = async (id) => (await eng.listAllProducts(paths)).find((p) => p.id === id).product
  return { gen, validate, catalog, root }
}

/** A PEM private-key armour line, assembled at runtime so the literal never
 *  trips a secrets scan. */
const pemLine = ['-----', 'BEGIN', ' ', 'PRIVATE', ' KEY-----'].join('')

const demo = (instances, frameworks = []) => ({ id: 'demo', name: 'demo', description: 'demo', frameworks, instances })
const use = (name) => ({ block: `local/${name}`, prefix: name.toUpperCase(), cfg: {} })

test("a block's declaration becomes device_data.csv at the tree root, and its rows come back", async (t) => {
  const { gen } = setup(t, {
    cloud: { device_data: { namespace: 'cloud', keys: [
      { key: 'endpoint', encoding: 'string', label: 'Endpoint' },
      { key: 'port', encoding: 'i32', default: 8883, label: 'Port', required: false },
      { key: 'cert', type: 'file', encoding: 'binary', label: 'Certificate (PEM)' },
    ] } },
  })
  const { result, outDir } = await gen(demo([use('cloud')]))
  const body = readFileSync(join(outDir, 'device_data.csv'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
  assert.deepEqual(body, [
    'key,type,encoding,value,label,required',
    'cloud,namespace,,,,',
    'endpoint,data,string,,Endpoint,yes',
    'port,data,i32,8883,Port,no',
    'cert,file,binary,,Certificate (PEM),yes',
  ])
  assert.deepEqual(result.deviceData[1], {
    namespace: 'cloud', key: 'port', type: 'data', encoding: 'i32', default: '8883',
    label: 'Port', required: false, from: ['local/cloud'],
  })
})

test('a product whose blocks declare nothing gets no device_data.csv', async (t) => {
  const { gen, catalog } = setup(t)
  const { result, outDir } = await gen(await catalog('smart-plug'))
  assert.equal(existsSync(join(outDir, 'device_data.csv')), false)
  assert.deepEqual(result.deviceData, [])
})

test('blocks merge: a shared key is one row, and each namespace is opened once', async (t) => {
  const { gen } = setup(t, {
    a: { device_data: { namespace: 'one', keys: [{ key: 'token', encoding: 'string', label: 'API token, v2' }] } },
    b: { device_data: { namespace: 'two', keys: [{ key: 'serial', encoding: 'string' }] } },
    c: { device_data: { namespace: 'one', keys: [
      { key: 'token', encoding: 'string', label: 'API token, v2' },
      { key: 'region', encoding: 'u8', default: 3, required: false },
    ] } },
  })
  const { result, outDir } = await gen(demo([use('a'), use('b'), use('c'), use('a')]))
  const body = readFileSync(join(outDir, 'device_data.csv'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
  assert.deepEqual(body, [
    'key,type,encoding,value,label,required',
    'one,namespace,,,,',
    'token,data,string,,"API token, v2",yes',
    'region,data,u8,3,region,no',
    'two,namespace,,,,',
    'serial,data,string,,serial,yes',
  ])
  assert.deepEqual(result.deviceData[0].from, ['local/a', 'local/c'])
})

test('two blocks declaring one key differently are refused, before any file is written', async (t) => {
  const { gen, validate, root } = setup(t, {
    a: { device_data: { namespace: 'one', keys: [{ key: 'token', encoding: 'string' }] } },
    b: { device_data: { namespace: 'one', keys: [{ key: 'token', type: 'file', encoding: 'binary' }] } },
  })
  const product = demo([use('a'), use('b')])
  const { errors } = await validate(product)
  assert.ok(errors.some((e) => /'one\/token' is declared differently by local\/a and local\/b/.test(e.message)),
    errors.map((e) => e.message).join('\n'))
  const outDir = join(root, 'existing-tree')
  mkdirSync(outDir)
  writeFileSync(join(outDir, 'keep'), '')
  await assert.rejects(gen(product, outDir), /declared differently by local\/a and local\/b/)
  assert.ok(existsSync(join(outDir, 'keep')), 'the existing tree is untouched')
})

test('validateBlock refuses a declaration the platform would refuse', () => {
  const check = (keys, namespace = 'ns') =>
    eng.validateBlock({ id: 'x', kind: 'behavior', device_data: { namespace, keys } }).errors.map((e) => e.message)
  assert.deepEqual(check([{ key: 'ok', encoding: 'string' }, { key: 'cert', type: 'file', encoding: 'binary' }]), [])
  const cases = [
    [[{ key: 'cert', type: 'file', encoding: 'binary', default: 'x' }], /a file key takes no default/],
    [[{ key: 'cert', type: 'file', encoding: 'i32' }], /encoding 'i32' is not one of/],
    [[{ key: 'a_key_that_is_too_long', encoding: 'string' }], /longer than 15 bytes/],
    [[{ key: '#comment', encoding: 'string' }], /only letters, digits and '_'/],
    [[{ key: 'n', encoding: 'u8', default: 300 }], /out of range for u8/],
    [[{ key: 'n', encoding: 'u8', default: 'abc' }], /not an integer/],
    [[{ key: 'h', encoding: 'hex2bin', default: 'abc' }], /even-length hex/],
    [[{ key: 'k', encoding: 'string', default: pemLine }], /holds a private key/],
    [[{ key: 'k', encoding: 'string' }, { key: 'k', encoding: 'string' }], /declared twice/],
    [[{ key: 'k', encoding: 'string', label: 'two\nlines' }], /single-line string/],
    [[{ key: 'k', encoding: 'string', required: 'yes' }], /required must be true or false/],
    [[{ key: 'k', encoding: 'string' }], /namespace 'a namespace' may use only/, 'a namespace'],
    [[], /keys must be a non-empty list/],
  ]
  for (const [keys, want, namespace] of cases) {
    const errors = check(keys, namespace)
    assert.ok(errors.some((m) => want.test(m)), `${JSON.stringify(keys)} → ${errors.join(' | ') || '(no error)'}`)
  }
})

test("the product's own keys follow the blocks', under the namespace no block may use", async (t) => {
  const { gen } = setup(t, {
    cloud: { device_data: { namespace: 'cloud', keys: [{ key: 'endpoint', encoding: 'string', label: 'Endpoint' }] } },
  })
  const product = demo([use('cloud')])
  const deviceData = [
    { key: 'owm_key', type: 'data', encoding: 'string', label: 'OpenWeather API key', required: true },
    { key: 'ca', type: 'file', encoding: 'binary', label: 'Server CA', required: false },
  ]
  const outDir = join(mkdtempSync(join(tmpdir(), 'zc-devdata-p-')), 'out')
  t.after(() => rmSync(dirname(outDir), { recursive: true, force: true }))
  const result = await gen(product, outDir, deviceData)
  const body = readFileSync(join(outDir, 'device_data.csv'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
  assert.deepEqual(body, [
    'key,type,encoding,value,label,required',
    'cloud,namespace,,,,',
    'endpoint,data,string,,Endpoint,yes',
    'zc_app,namespace,,,,',
    'owm_key,data,string,,OpenWeather API key,yes',
    'ca,file,binary,,Server CA,no',
  ])
  assert.deepEqual(result.result.deviceData.map((r) => r.from), [['local/cloud'], ['product'], ['product']])

  // With no block declaring anything, the product's keys alone make the file.
  const alone = await gen(demo([]), undefined, deviceData)
  assert.deepEqual(alone.result.deviceData.map((r) => `${r.namespace}/${r.key}`), ['zc_app/owm_key', 'zc_app/ca'])
})

test("an invalid product key stops generation before the tree is touched", async (t) => {
  const { gen, root } = setup(t)
  const outDir = join(root, 'existing-tree')
  mkdirSync(outDir)
  writeFileSync(join(outDir, 'keep'), '')
  await assert.rejects(gen(demo([]), outDir, [{ key: 'k', type: 'file', encoding: 'binary', default: 'x' }]),
    /product: device_data key 'k': a file key takes no default/)
  assert.ok(existsSync(join(outDir, 'keep')))
})

test("a block may not declare keys in the product's namespace", () => {
  const errors = eng.validateBlock({ id: 'x', kind: 'behavior', device_data: { namespace: 'zc_app', keys: [{ key: 'k', encoding: 'string' }] } })
    .errors.map((e) => e.message)
  assert.ok(errors.some((m) => /'zc_app' holds the product's own keys/.test(m)), errors.join('\n'))
})

test('aws_iot declares its zc_aws identity, reads it from fctry only, and Wi-Fi from the console\'s NVS', async (t) => {
  const { gen, catalog } = setup(t)
  const { result, outDir } = await gen(await catalog('aws-iot-conn-demo'))
  const body = readFileSync(join(outDir, 'device_data.csv'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
  assert.deepEqual(body, [
    'key,type,encoding,value,label,required',
    'zc_aws,namespace,,,,',
    'endpoint,data,string,,AWS IoT endpoint,yes',
    'port,data,i32,8883,MQTT port,no',
    'thing,data,string,,Thing name,yes',
    'cert,file,binary,,Device certificate (PEM),yes',
    'key,file,binary,,Private key (PEM),yes',
    'rootca,file,binary,,Root CA (PEM),no',
  ])
  assert.deepEqual(result.deviceData.map((r) => r.from), result.deviceData.map(() => ['frameworks/aws_iot']))
  const src = readFileSync(join(outDir, 'components/app_aws_iot/app_aws_iot.cpp'), 'utf8')
  // The namespace and keys the firmware reads are the ones it declares.
  assert.match(src, /FCTRY_PART = "fctry"/)
  assert.match(src, /NVS_NS = "zc_aws"/)
  assert.match(src, /nvs_open_from_partition\(FCTRY_PART, NVS_NS, NVS_READONLY, &h\)/)
  for (const key of ['endpoint', 'thing']) assert.match(src, new RegExp(`load_str\\(h, "${key}"`))
  for (const key of ['cert', 'key', 'rootca']) assert.match(src, new RegExp(`load_pem\\(h, "${key}"`))
  assert.match(src, /nvs_get_i32\(h, "port"/)
  // Wi-Fi is not device data: it comes from the default partition only.
  const wifi = src.slice(src.indexOf('static void load_wifi'))
  assert.match(wifi, /nvs_open\(NVS_NS, NVS_READONLY, &h\)/)
  assert.match(wifi, /"ssid"[\s\S]*"pass"/)
  assert.ok(!/fctry/i.test(wifi.slice(0, wifi.indexOf('\n}\n'))), 'load_wifi never reads fctry')
  // A flashed PEM has no NUL; the loader makes room for one.
  assert.match(src, /malloc\(n \+ 1\)/)
})

test('a key naming the prefix gives each instance a value of its own', async (t) => {
  const { gen, validate } = setup(t, {
    hook: { device_data: { namespace: 'hook', keys: [{ key: '{{prefix_lc}}_url', encoding: 'string', label: 'URL ({{prefix_lc}})' }] } },
  })
  const of = (...prefixes) => demo(prefixes.map((prefix) => ({ block: 'local/hook', prefix, cfg: {} })))
  assert.deepEqual((await validate(of('DOOR', 'BELL'))).errors, [])
  const { result } = await gen(of('DOOR', 'BELL'))
  assert.deepEqual(result.deviceData.map((r) => [r.key, r.label]), [['door_url', 'URL (door)'], ['bell_url', 'URL (bell)']])

  const long = of('A_LONG_PREFIX')
  assert.match((await validate(long)).errors.map((e) => e.message).join('\n'), /'a_long_prefix_url' is longer than 15 bytes/)
  await assert.rejects(gen(long), /'a_long_prefix_url' is longer than 15 bytes/)
})

test('webrtc declares its zc_webrtc identity, reads it from fctry only, and keeps only Wi-Fi on the console', async (t) => {
  const { gen } = setup(t)
  const { result, outDir } = await gen(demo([], ['vision', 'webrtc']), undefined, undefined, 'esp32s3')
  const body = readFileSync(join(outDir, 'device_data.csv'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
  assert.deepEqual(body, [
    'key,type,encoding,value,label,required',
    'zc_webrtc,namespace,,,,',
    'endpoint,data,string,,AWS IoT credential endpoint,yes',
    'thing,data,string,,Thing name,yes',
    'role_alias,data,string,,IoT role alias,yes',
    'region,data,string,,AWS region (default from the endpoint),no',
    'channel,data,string,,Signaling channel (default the thing name),no',
    'cert,file,binary,,Device certificate (PEM),yes',
    'key,file,binary,,Private key (PEM),yes',
  ])
  assert.ok(result.deviceData.every((r) => r.from.join() === 'frameworks/webrtc'))

  const dir = join(outDir, 'components/app_webrtc_stream')
  const src = readFileSync(join(dir, 'zc_webrtc_config.cpp'), 'utf8')
  assert.match(src, /FCTRY_PART = "fctry"/)
  assert.match(src, /NVS_NS = "zc_webrtc"/)
  assert.match(src, /nvs_open_from_partition\(FCTRY_PART, NVS_NS, NVS_READONLY, &h\)/)
  assert.match(src, /malloc\(n \+ 1\)/, 'a flashed PEM has no NUL: the loader adds one')
  assert.ok(!/nvs_set_|nvs_erase|NVS_READWRITE/.test(src), 'nothing on the device writes the identity')

  const header = readFileSync(join(dir, 'include/app_webrtc_stream.h'), 'utf8')
  assert.match(header, /esp_err_t app_webrtc_set_wifi\(/)
  assert.match(header, /bool app_webrtc_configured\(void\);/)
  for (const fn of ['set_endpoint', 'set_thing', 'set_role_alias', 'set_region', 'set_channel',
                    'set_cert', 'set_key', 'clear_credentials']) {
    assert.ok(!header.includes(`app_webrtc_${fn}`), `app_webrtc_stream.h has no app_webrtc_${fn}`)
  }
  const console = readFileSync(join(dir, 'zc_webrtc_console.cpp'), 'utf8')
  const registered = [...console.matchAll(/\{ "(webrtc-[a-z-]+)",/g)].map((m) => m[1])
  assert.deepEqual(registered, ['webrtc-setup', 'webrtc-wifi', 'webrtc-status'])
})
