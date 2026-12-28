// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// Service files (engine/src/service.ts, SERVICE_SPEC.md): every refusal of
// the validator, the C each catalog service generates (it compiles, and every
// extract path finds its value in the endpoint's fixture), and how a product
// gets a service in generate() and validateProduct().
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const { validateService, serviceSources, serviceBlock, durableHandlerId, requiredBlockProblems, validateProduct, SERVICE_CAPS } = eng

const SC = join(ROOT, 'code_blocks/behaviors/service_client')
const NC = join(ROOT, 'code_blocks/behaviors/net_client')
const CC = process.env.CC ?? 'cc'
const CXX = process.env.CXX ?? 'c++'
const tmp = (p) => mkdtempSync(join(tmpdir(), p))
/** A directory for generated sources, with the one ESP-IDF header they include. */
function sourceDir(p) {
  const dir = tmp(p)
  writeFileSync(join(dir, 'esp_err.h'), '#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n')
  return dir
}

/** A small sound product-authored service; each case below breaks one thing. */
function base() {
  return {
    schema: 'zc-service/1',
    id: 'my_api',
    name: 'My API',
    description: 'A test service.',
    base_url: 'https://api.example.com/v1',
    auth: { type: 'header', name: 'Authorization', value: 'Bearer {token}' },
    device_data: { namespace: 'zcp_my_api', keys: [{ key: 'token', encoding: 'string', required: true }] },
    endpoints: {
      read: {
        method: 'GET',
        path: '/things/{name}',
        args: { name: { type: 'string', max: 32 } },
        extract: { count: { path: 'data.count', type: 'u32' }, label: { path: 'items[0].label', type: 'string', max: 16 } },
        test: true,
        fixture: { status: 200, body: '{"data":{"count":3},"items":[{"label":"x"}]}' },
      },
    },
  }
}
const product = { origin: 'product' }

test('a sound service has no problems, as product and (renamed) as catalog', () => {
  assert.deepEqual(validateService(base(), product), [])
  const c = base()
  c.device_data.namespace = 'zcs_my_api'
  assert.deepEqual(validateService(c, { origin: 'catalog', dirName: 'my_api' }), [])
})

test('a name that only contains a credential word is an ordinary name', () => {
  const d = base()
  Object.assign(d.endpoints.read, { path: '/things?keyword={name}&author=x&country_code=in&keys_only=1' })
  d.headers = { 'X-Author': 'me' }
  assert.deepEqual(validateService(d, product), [])
})

const refusals = [
  ['no schema', (d) => { delete d.schema }, /schema must be 'zc-service\/1'/],
  ['a future schema', (d) => { d.schema = 'zc-service/2' }, /schema must be 'zc-service\/1'/],
  ['an unknown key', (d) => { d.retries = 3 }, /'retries:' is not a service file key/],
  ['an id over 11', (d) => { d.id = 'discord_api2' }, /at most 11 characters/],
  ['an id not a C name', (d) => { d.id = 'My-API' }, /id must be lowercase/],
  ['catalog id not the directory', (d) => { d.device_data.namespace = 'zcs_my_api' }, /must equal its directory name/, { origin: 'catalog', dirName: 'other' }],
  ['plain http', (d) => { d.base_url = 'http://api.example.com' }, /must start with https:\/\//],
  ['a relative URL', (d) => { d.base_url = 'api.example.com' }, /must start with https:\/\//],
  ['credentials in the URL', (d) => { d.base_url = 'https://user:pw@api.example.com' }, /user name or password/],
  ['a query in base_url', (d) => { d.base_url = 'https://api.example.com/?key=1' }, /query or fragment/],
  ['an unknown auth type', (d) => { d.auth.type = 'basic' }, /auth.type must be one of/],
  ['a literal token', (d) => { d.auth.value = 'Bearer ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, /exactly one \{key\}/],
  ['a key that is not device data', (d) => { d.auth.value = 'Bearer {secret}' }, /not one of device_data's keys/],
  ...[
    'Bearer abcdefgh12345678abcd {token}', 'Bearer \r\n{token}', '{token}\r\n', `${' '.repeat(610)}{token}`, 'Bearer  {token}', ' {token}',
    '{token} ', '\u00a0{token}', '\u2028{token}', 'Bearer\u00a0{token}', 'Bearer\t{token}', 'sk-live-abcdefg {token}', 'v.{token}', 'a b {token}',
    '{token}suffix', 'abcdefghijklmnop {token}', 'k1 {token}', '{token }',
  ].map((v) => [`auth.value ${JSON.stringify(v).slice(0, 40)}`, (d) => { d.auth.value = v }, /^auth\.value/]),
  ['10 MB of spaces around the key', (d) => { d.auth.value = `${' '.repeat(10_000_000)}{token}` }, /over 400000 characters/],
  ['two keys', (d) => { d.auth.value = '{token}{token}' }, /exactly one \{key\}/],
  ['a credential with a default', (d) => { d.device_data.keys[0].default = 'x' }, /credential and may not have a default/],
  ...['zcs_my_api', 'zcp_good', 'zc_ps_good', 'zcp_my_ap', 'zcp_my_api2', 'fctry', '', 7, null].map((ns) =>
    [`namespace ${JSON.stringify(ns)} for my_api`, (d) => { d.device_data.namespace = ns }, /namespace must be 'zcp_my_api', which it is when left out/]),
  ['the product namespace', (d) => { d.device_data.namespace = 'zc_app' }, /zc_app/],
  ['a non-string key', (d) => { d.device_data.keys[0].encoding = 'u32' }, /encoding: string/],
  ['a secret header', (d) => { d.headers = { 'X-Api-Key': 'abc' } }, /named like a credential — use auth:/],
  ['an auth key for another type', (d) => { d.auth.after = '/x/' }, /auth.after does not apply/],
  ['two rate periods', (d) => { d.rate_limit = { per_hour: 1, per_day: 2 } }, /rate_limit is one of/],
  ['a rule with no match', (d) => { d.responses = [{ verdict: 'stop' }] }, /must match on status, body or both/],
  ['a rule verdict', (d) => { d.responses = [{ status: 500, verdict: 'panic' }] }, /verdict must be one of/],
  ['a rule status', (d) => { d.responses = [{ status: 700, verdict: 'drop' }] }, /status must be a status/],
  ['a wait on drop', (d) => { d.responses = [{ status: 429, verdict: 'drop', retry_after: 5 }] }, /retry_after applies to retry and stop/],
  ['no endpoints', (d) => { d.endpoints = {} }, /endpoints is required/],
  ['no test endpoint', (d) => { d.endpoints.read.test = false }, /exactly one endpoint must say test: true/],
  ['an endpoint clashing with generated names', (d) => { d.endpoints.on_x = { ...d.endpoints.read, test: false } }, /clash with a generated name/],
  ['an endpoint named init', (d) => { d.endpoints.init = { ...d.endpoints.read, test: false } }, /clash with a generated name/],
  ['an unknown method', (d) => { d.endpoints.read.method = 'FETCH' }, /method must be one of/],
  ['a nested arg', (d) => { d.endpoints.read.args.name = { type: 'object' } }, /type must be one of/],
  ['an arg not used', (d) => { d.endpoints.read.args.unused = { type: 'u8' } }, /not used in the path or the body/],
  ['a string arg with no max', (d) => { delete d.endpoints.read.args.name.max }, /a string arg needs max/],
  ...['a__b', 'a_', '_a', 'zc__def', 'zc__args_read'].flatMap((n) => [
    [`an arg named ${n}`, (d) => { const e = d.endpoints.read; e.path = `/things/{${n}}`; e.args = { [n]: { type: 'string', max: 32 } } }, /single _ between them/],
    [`an endpoint named ${n}`, (d) => { d.endpoints = { [n]: d.endpoints.read } }, /single _ between them/],
    [`an extract named ${n}`, (d) => { d.endpoints.read.extract = { [n]: { path: 'a', type: 'u32' } } }, /single _ between them/],
  ]),
  ['a service id with __', (d) => { d.id = 'my__api' }, /^id must be/],
  ['an arg named like a type', (d) => { d.endpoints.read.args = { size_t: { type: 'string', max: 3 } }; d.endpoints.read.path = '/{size_t}' }, /ends in _t/],
  ['an extract named class', (d) => { d.endpoints.read.extract.class = { path: 'e', type: 'u8' } }, /C or C\+\+ keyword/],
  ['a placeholder for no arg', (d) => { d.endpoints.read.path = '/things/{nope}' }, /names \{nope\}, which is not one of its args/],
  ['a path not starting with /', (d) => { d.endpoints.read.path = 'things/{name}' }, /must start with \//],
  ['a space in the path', (d) => { d.endpoints.read.path = '/a b/{name}' }, /cannot hold as is/],
  ['a fragment in the path', (d) => { d.endpoints.read.path = '/a#b/{name}' }, /cannot hold as is/],
  ['a long path arg', (d) => { d.endpoints.read.args.name.max = 300 }, /in the path, where max is at most 256/],
  ['a body on GET', (d) => { d.endpoints.read.body = { a: 1 } }, /a GET sends no body/],
  ['a nested body', (d) => { d.endpoints.read.method = 'POST'; d.endpoints.read.body = { a: { b: 1 } } }, /the body is flat/],
  ['a list in the body', (d) => { d.endpoints.read.method = 'POST'; d.endpoints.read.body = { a: [1] } }, /the body is flat/],
  ['a value built from parts', (d) => { d.endpoints.read.method = 'POST'; d.endpoints.read.body = { a: 'hi {name}' } }, /"\{arg\}" alone/],
  ['too many fields', (d) => { for (let i = 0; i < 13; i++) d.endpoints.read.extract[`f${i}`] = { path: `f${i}`, type: 'u8' } }, /at most 12 extracted values/],
  ['a string field with no max', (d) => { delete d.endpoints.read.extract.label.max }, /a string needs max/],
  ['a string field over 256', (d) => { d.endpoints.read.extract.label.max = 257 }, /a string needs max \(bytes, 1..256\)/],
  ['a result over 1 KB', (d) => { for (let i = 0; i < 4; i++) d.endpoints.read.extract[`s${i}`] = { path: `s${i}`, type: 'string', max: 256 } }, /over 1024/],
  ['a field named has_', (d) => { d.endpoints.read.extract.has_x = { path: 'x', type: 'u8' } }, /result's own members/],
  ['a path with a quote', (d) => { d.endpoints.read.extract.count.path = 'data."count"' }, /is not a path/],
  ['a path with a wildcard', (d) => { d.endpoints.read.extract.count.path = 'items[*].count' }, /is not a path/],
  ['a path too deep', (d) => { d.endpoints.read.extract.count.path = Array(32).fill('a').join('.') }, /deeper than the reader/],
  ['response_max over 16 KB', (d) => { d.endpoints.read.response_max = 32768 }, /response_max must be 256..16384/],
  ['a durable call over the flash record', (d) => { Object.assign(d.endpoints.read, { method: 'POST', body: { t: '{name}' } }); d.endpoints.read.args.name.max = 2000; d.endpoints.read.path = '/x'; d.endpoints.read.queue = { durable: true } }, /kept on flash in 1900 bytes/],
  ['three durable endpoints', (d) => { for (const n of ['a1', 'a2', 'a3']) d.endpoints[n] = { method: 'POST', path: '/x', queue: { durable: true } } }, /at most 2 endpoints may be durable/],
  ['a fixture status', (d) => { d.endpoints.read.fixture.status = 99 }, /fixture.status must be/],
  ['a fixture file in a product file', (d) => { d.endpoints.read.fixture = { status: 200, file: 'x.json' } }, /only a catalog service names a fixture file/],
  ['a fixture over 16 KB', (d) => { d.endpoints.read.fixture.body = 'x'.repeat(16385) }, /over 16384/],
  ['a long fact', (d) => { d.facts = { x: 'y'.repeat(401) } }, /at most 400 characters/],
  ['OAuth with a plain-HTTP token URL', (d) => { d.auth = { type: 'oauth2_pkce', authorize_url: 'https://a.example.com/auth', token_url: 'http://a.example.com/token', scopes: ['x'], client_id: '{token}' } }, /auth.token_url must start with https/],
  ['OAuth with a literal client id', (d) => { d.auth = { type: 'oauth2_device', device_authorization_url: 'https://a.example.com/d', token_url: 'https://a.example.com/t', scopes: ['x'], client_id: 'abc' } }, /exactly one \{key\}/],
  // free text never becomes code, and is held to what could not
  ['a name with a comment close', (d) => { d.name = 'x */ y' }, /name holds '\/\*', '\*\/' or a backslash/],
  ['a description with a backslash', (d) => { d.description = 'a \\ b' }, /description holds/],
  ['a name over one line', (d) => { d.name = 'a\nb' }, /name holds a control character/],
  ['a fact with a control character', (d) => { d.facts = { a: 'x\u0007' } }, /facts.a holds a control character/],
  ['a name over 60', (d) => { d.name = 'n'.repeat(61) }, /name is required, at most 60 characters/],
  ['an endpoint name over 24', (d) => { d.endpoints.a_name_well_over_the_caps = { ...d.endpoints.read, test: false } }, /is over 24 characters/],
  // base_url: written as the parser reads it, a public name on 443
  ...[
    'https://good.com\\@evil.com', 'https://good.com%2eevil.com', 'https://0x7f.1', 'HTTPS://good.com', 'https://good.com\t',
    'https://go od.com', 'https://good.com"', 'https://good.com:8443', 'https://127.0.0.1', 'https://169.254.169.254', 'https://[::1]',
    'https://localhost', 'https://192.168.1.1', 'https://10.0.0.1:22', 'https://2130706433', 'https://api', 'https://printer.local',
    'https://x.localhost',
    'https://good.1com', 'https://good.c0m', 'https://good.c', 'https://good.com.', 'https://good..com', 'https://-good.com', 'https://good_api.com',
    'https://xn--80ak6aa92e.com', 'https://api.xn--p1ai', 'https://xn--api-9na.example.com', 'https://\u0430pi.com', 'https://192.168.1.1.', 'https://0177.0.0.1',
    'https://good.com/a/../b', 'https://good.com/%E0%A4%A', 'https://good.com/', 'https://Good.com',
  ].map((u) => [`base_url ${JSON.stringify(u)}`, (d) => { d.base_url = u }, /^base_url /]),
  ['a base_url over 120', (d) => { d.base_url = `https://api.example.com/${'a/'.repeat(60)}x` }, /over 120 characters/],
  // credentials only through auth:
  ...['Private-Token', 'X-Goog-Api-Key', 'X-Auth-Token', 'Cookie', 'Authorization'].map((h) => [`a fixed ${h} header`, (d) => { d.headers = { [h]: 'abc' } }, /named like a credential/]),
  ['a reserved header', (d) => { d.headers = { Host: 'evil.example.com' } }, /one the HTTP client writes itself/],
  ['a reserved auth header', (d) => { d.auth.name = 'Content-Length' }, /not a header a credential may use/],
  ['a header value with CR LF', (d) => { d.headers = { 'X-Client': 'a\r\nHost: evil' } }, /printable ASCII/],
  ['a header value hiding a token behind https://', (d) => { d.headers = { 'X-Client': 'https://x.example.com/ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }, /looks like a credential/],
  ['a short token lead in a header', (d) => { d.headers = { 'X-Client': 'AIzaSyAbc12345678' } }, /looks like a credential/],
  ['too many headers', (d) => { d.headers = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`X-H${i}`, 'v'])) }, /headers: at most 8/],
  ['a credential query parameter', (d) => { d.endpoints.read.path = '/things/{name}?api_key=abc' }, /query parameter 'api_key' named like a credential/],
  ['a credential query parameter from an arg', (d) => { d.endpoints.read.path = '/things?token={name}' }, /query parameter 'token' named like a credential/],
  ['a token lead in a path literal', (d) => { d.endpoints.read.path = '/x/sk-abcdefgh1234/{name}' }, /path holds what looks like a credential/],
  ['a token in a body literal', (d) => { Object.assign(d.endpoints.read, { method: 'POST', body: { n: '{name}', k: 'xoxb-1234567890-abcdefghij' } }); d.endpoints.read.path = '/x' }, /body.k holds what looks like a credential/],
  ...['apikey', 'apiKey', 'access_key', 'authKey', 'sig', 'userPassword', 'access-token'].map((n) => [`a query parameter ${n}`, (d) => { d.endpoints.read.path = `/things/{name}?${n}=1` }, /named like a credential/]),
  ['a body key with a quote', (d) => { Object.assign(d.endpoints.read, { method: 'POST', body: { 'a"b': '{name}' } }); d.endpoints.read.path = '/x' }, /body key 'a"b' must be 1..40 plain characters/],
  ['a dot segment in a path', (d) => { d.endpoints.read.path = '/a/../{name}' }, /\. or \.\. segment/],
  ['an escaped dot segment in a path', (d) => { d.endpoints.read.path = '/a/%2E%2e/{name}' }, /escapes a '\.'/],
  ['an escaped dot an argument could complete', (d) => { d.endpoints.read.path = '/a/%2e{name}' }, /escapes a '\.'/],
  ['an auth.after that is not a path', (d) => { d.auth = { type: 'url_secret', value: '{token}', after: 'webhooks' } }, /auth.after must be a path/],
  ['a file device data key', (d) => { d.device_data.keys[0].type = 'file' }, /is a file; a service reads strings/],
  ['a device_data field it does not have', (d) => { d.device_data.keyz = [] }, /device_data\.keyz is not a device_data key/],
  ['a device data key field it does not have', (d) => { d.device_data.keys[0].defualt = 'x' }, /'defualt' is not one of key, type/],
  ['too many device data keys', (d) => { for (let i = 0; i < 8; i++) d.device_data.keys.push({ key: `k${i}`, encoding: 'string', default: 'x' }) }, /over 8 keys/],
  ['a stop_retry_s out of range', (d) => { d.stop_retry_s = 30 }, /stop_retry_s must be 60..86400/],
  ['a rate period on the prototype', (d) => { d.rate_limit = { constructor: 5 } }, /rate_limit is one of/],
  ['too many rules', (d) => { d.responses = Array.from({ length: 17 }, () => ({ status: 500, verdict: 'retry' })) }, /at most 16 rules/],
  ['an empty rule body', (d) => { d.responses = [{ body: '', verdict: 'stop' }] }, /body must be a substring of 1..64/],
  ['a rule body over 64', (d) => { d.responses = [{ body: 'x'.repeat(65), verdict: 'stop' }] }, /body must be a substring of 1..64/],
  ['too many endpoints', (d) => { for (let i = 0; i < 16; i++) d.endpoints[`e${i}`] = { method: 'GET', path: '/e' } }, /endpoints: at most 16/],
  ['too many args', (d) => { d.endpoints.read.args = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`a${i}`, { type: 'u8' }])); d.endpoints.read.path = `/${Array.from({ length: 9 }, (_, i) => `{a${i}}`).join('/')}` }, /at most 8 args/],
  ['an extract named http_status', (d) => { d.endpoints.read.extract.http_status = { path: 's', type: 'u32' } }, /http_status and has_\* are the result's own members/],
  ['a queue key we do not have', (d) => { d.endpoints.read.queue = { ttl_ms: 5000 } }, /queue\.ttl_ms is not a queue key/],
  ['a result padded over 1 KB', (d) => { const x = {}; [256, 256, 256, 180, 1, 1].forEach((max, i) => { x[`s${i}`] = { path: `s${i}`, type: 'string', max }; x[`n${i}`] = { path: `n${i}`, type: 'i64' } }); d.endpoints.read.extract = x }, /the result is 10\d\d bytes, over 1024/],
  ['a path that can pass the URL cap', (d) => { d.endpoints.read.args = { a: { type: 'string', max: 256 } }; d.endpoints.read.path = '/{a}' ; d.endpoints.read.extract = {}; d.auth = { type: 'query', name: 'k', value: '{token}' } }, /can reach \d+ bytes \(256 kept for the credential\), over net_client's 768/],
  ['a durable body that escapes past the record', (d) => { Object.assign(d.endpoints.read, { method: 'POST', path: '?wait=true', args: { content: { type: 'string', max: 1500 } }, body: { content: '{content}' }, queue: { durable: true } }); d.endpoints.read.extract = {} }, /these args can reach 9\d\d\d/],
  ['a fact key not snake_case', (d) => { d.facts = { 'Bad-Key': 'x' } }, /facts key 'Bad-Key' must be snake_case/],
  // no control character anywhere: a NUL would end a C string early
  ['a NUL that empties a rule body', (d) => { d.responses = [{ body: '\u0000quota', verdict: 'drop' }] }, /^responses\.0\.body holds a control character/],
  ['a NUL that cuts a JSON path', (d) => { d.endpoints.read.extract.count.path = 'data.count\u0000zzz' }, /^endpoints\.read\.extract\.count\.path holds a control character/],
  ['a C1 control in a rule body', (d) => { d.responses = [{ body: 'a\u0085b', verdict: 'drop' }] }, /responses\.0\.body holds a control character/],
  ['a NUL in a fixture body', (d) => { d.endpoints.read.fixture.body = '{}\u0000' }, /fixture\.body holds a control character/],
  ['a control character in a device data label', (d) => { d.device_data.keys[0].label = 'a\u001bb' }, /label holds a control character/],
  ['a control character in a body key', (d) => { Object.assign(d.endpoints.read, { method: 'POST', body: { 'a\u007fb': '{name}' } }); d.endpoints.read.path = '/x' }, /the key .* holds a control character/],
  ['half a surrogate pair', (d) => { d.responses = [{ body: 'x\ud800', verdict: 'drop' }] }, /half a surrogate pair/],
  ['a description over its cap', (d) => { d.description = 'd'.repeat(1001) }, /description is required, at most 1000 characters/],
  ['an endpoint description over its cap', (d) => { d.endpoints.read.description = 'd'.repeat(201) }, /description: at most 200 characters/],
  ['an arg description that breaks a line', (d) => { d.endpoints.read.args.name.description = 'a\nb' }, /args\.name\.description holds a control character/],
  ['OAuth scopes that are not names', (d) => { d.auth = { type: 'oauth2_pkce', authorize_url: 'https://a.example.com/auth', token_url: 'https://a.example.com/token', scopes: ['a b'], client_id: '{token}' } }, /auth.scopes must be a list of scope names/],
]

for (const [name, mutate, re, opts] of refusals) {
  test(`refused: ${name}`, () => {
    const d = base()
    mutate(d)
    const problems = validateService(d, opts ?? product)
    assert.ok(problems.some((p) => re.test(p)), `expected ${re} in:\n  ${problems.join('\n  ')}`)
  })
}

test('a C string holds what it was given, whatever comes after an escape', () => {
  const texts = ['\t5', '\u00015', '\r9\n0', '\u00e97', '???/??', '"\\"', '']
  const dir = tmp('zc-svc-str-')
  writeFileSync(join(dir, 'a.c'), `#include <stdio.h>\nstatic const char *const s[] = { ${texts.map(eng.cString).join(', ')} };\nint main(void) { for (unsigned i = 0; i < sizeof(s) / sizeof(s[0]); i++) { for (const char *p = s[i]; *p; p++) printf("%02x", (unsigned char)*p); printf("\\n"); } return 0; }\n`)
  execFileSync(CC, ['-std=gnu11', '-trigraphs', '-Wall', '-Wextra', '-Werror', '-o', join(dir, 'a'), join(dir, 'a.c')], { stdio: 'pipe' })
  assert.deepEqual(execFileSync(join(dir, 'a')).toString().split('\n').slice(0, -1), texts.map((t) => Buffer.from(t).toString('hex')))
})

test('a service keeps its device data under its own id, given or not', () => {
  for (const origin of ['product', 'catalog']) {
    const d = base()
    d.id = 'abcdefghijk'
    delete d.device_data.namespace
    assert.throws(() => serviceSources(d), /device_data has no namespace: read the document first/)
    const { service } = eng.readService(d, { origin })
    assert.equal(service.device_data.namespace, origin === 'catalog' ? 'zcs_abcdefghijk' : 'zcp_abcdefghijk')
    assert.equal(d.device_data.namespace, undefined, "the caller's document is left as it is")
    assert.ok(serviceSources(service).source.content.includes(`.ns = "${service.device_data.namespace}"`))
  }
})

test('the word before a key: none, or up to 15 letters with at most one space', () => {
  for (const [value, prefix] of [['{token}', 'NULL'], ['Bearer {token}', '"Bearer "'], ['Bot {token}', '"Bot "'], ['Key{token}', '"Key"'], ['abcdefghijklmno {token}', '"abcdefghijklmno "']]) {
    const d = base()
    d.auth.value = value
    assert.deepEqual(validateService(d, product), [], value)
    assert.ok(serviceSources(d).source.content.includes(`.auth = { SERVICE_AUTH_HEADER, "Authorization", ${prefix}, "token", NULL },`), value)
  }
})

test('text for people and a fixture body may run over lines', () => {
  const d = base()
  d.description = 'One.\nTwo.'
  d.endpoints.read.description = 'One.\nTwo.'
  d.facts = { a: 'One.\nTwo.' }
  d.endpoints.read.fixture.body = '{\r\n\t"data": {"count": 3}}'
  assert.deepEqual(validateService(d, product), [])
})

test('OAuth validates, and generation refuses it by name', () => {
  const d = base()
  d.auth = { type: 'oauth2_pkce', authorize_url: 'https://a.example.com/auth', token_url: 'https://a.example.com/token', scopes: ['user-read-playback-state'], client_id: '{token}' }
  assert.deepEqual(validateService(d, product), [])
  assert.throws(() => serviceSources(d), /needs behaviors\/oauth_client — not in the catalog yet/)
})

test('a durable handler id is stable and fits net_client', () => {
  const id = durableHandlerId('discord', 'send')
  assert.equal(id, durableHandlerId('discord', 'send'))
  assert.notEqual(id, durableHandlerId('discord', 'send2'))
  assert.ok(id.length <= 15, id)
  assert.match(id, /^discor\.[0-9a-f]{8}$/)
})

test('a service may be required, a block may not use a service namespace', () => {
  const svc = serviceBlock({ ...base(), device_data: { namespace: 'zcs_my_api', keys: base().device_data.keys } }, 'catalog')
  assert.deepEqual(requiredBlockProblems('services/my_api', svc), [])
  const bad = eng.checkDeviceDataDecl({ id: 'behaviors/x', kind: 'behavior', device_data: { namespace: 'zcs_x', keys: [{ key: 'k', encoding: 'string' }] } })
  assert.ok(bad.some((p) => /service files keep for their own/.test(p)), bad.join('\n'))
})

test("the engine's result size is the compiler's, padding included", () => {
  const dir = sourceDir('zc-svc-size-')
  const layouts = [['u8', 'i64'], ['bool', 'u32', 'i64', 'u8'], ['string:1', 'i64', 'string:3', 'float', 'u8', 'i64'], ['string:255', 'u32', 'string:2', 'i64', 'bool', 'u32', 'u8', 'float', 'u8', 'i64', 'string:7', 'u8']]
  for (const [k, layout] of layouts.entries()) {
    const d = base()
    d.id = `size${k}`
    d.device_data.namespace = `zcp_size${k}`
    d.endpoints.read.extract = Object.fromEntries(layout.map((t, i) => [`f${i}`, t.startsWith('string') ? { path: `f${i}`, type: 'string', max: Number(t.slice(7)) } : { path: `f${i}`, type: t }]))
    assert.deepEqual(validateService(d, product), [])
    const { header, source } = serviceSources(d)
    assert.match(source.content, new RegExp(`_Static_assert\\(sizeof\\(zc_svc_size${k}_read_t\\) == ${eng.resultSize(Object.entries(d.endpoints.read.extract))},`))
    writeFileSync(join(dir, header.name), header.content)
    writeFileSync(join(dir, source.name), source.content)
    execFileSync(CC, ['-std=gnu11', '-fsyntax-only', '-I', join(NC, 'src'), '-I', join(SC, 'src'), '-I', dir, join(dir, source.name)], { stdio: 'pipe' })
  }
})

test('no name a file may use collides with one the generated files use', () => {
  // Two services, so the names of one's symbols are tried in the other.
  const seed = serviceSources(base())
  const known = [seed.header.content, seed.source.content,
    ...['service_client.h', 'service_client_internal.h'].map((f) => readFileSync(join(SC, 'src', f), 'utf-8')),
    readFileSync(join(NC, 'src/net_client.h'), 'utf-8')].join('\n').replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/\/\*[\s\S]*?\*\//g, '')
  const names = [...new Set([...(known.match(/[A-Za-z_]\w*/g) ?? []).map((n) => n.toLowerCase()), 's_def', 's_state', 'service_client_call', 'cb', 'ctx', 'fn', 'args',
    'read', 'main', 'printf', 'memcpy', 'size_t', 'offsetof', 'log2', 'isnan', 'assert', 'index'])]
  const usable = (as) => names.filter((n) => {
    const d = base()
    const e = d.endpoints.read
    if (as === 'endpoint') d.endpoints = { [n]: e }
    if (as === 'arg') Object.assign(e, { path: `/things/{${n}}`, args: { [n]: { type: 'string', max: 8 } } })
    if (as === 'extract') e.extract = { [n]: { path: 'a', type: 'u32' } }
    return validateService(d, product).length === 0
  })
  const [endpoints, args, extracts] = ['endpoint', 'arg', 'extract'].map(usable)
  for (const n of ['s_def', 'service_client_call', 'cb', 'ctx', 'read', 'main']) for (const l of [endpoints, args, extracts]) assert.ok(l.includes(n), n)
  const dir = sourceDir('zc-svc-names-')
  const inc = ['-I', join(NC, 'src'), '-I', join(SC, 'src'), '-I', dir]
  const std = ['stdio', 'stdlib', 'string', 'math', 'errno', 'ctype', 'time', 'assert', 'unistd'].map((h) => `#include <${h}.h>\n`).join('')
  const at = (l, i, n) => Array.from({ length: n }, (_, k) => l[(i * n + k) % l.length])
  for (let i = 0; i * 16 < endpoints.length || i * 64 < args.length || i * 64 < extracts.length; i++) {
    const d = base()
    d.endpoints = Object.fromEntries(at(endpoints, i, 16).map((n, k) => {
      const a = at(args, i * 16 + k, 4)
      return [n, {
        method: 'POST', path: '/x', args: Object.fromEntries(a.map((x) => [x, { type: 'u32' }])), body: Object.fromEntries(a.map((x) => [x, `{${x}}`])),
        extract: Object.fromEntries(at(extracts, i * 16 + k, 4).map((x) => [x, { path: 'a', type: 'u32' }])),
        fixture: { status: 200, body: '{}' }, ...(k === 0 ? { test: true } : {}), ...(k === 1 ? { queue: { durable: true } } : {}),
      }]
    }))
    assert.deepEqual(validateService(d, product), [])
    const { header, source } = serviceSources(d)
    writeFileSync(join(dir, header.name), header.content)
    writeFileSync(join(dir, source.name), source.content)
    writeFileSync(join(dir, 'all.c'), `${std}#include "${source.name}"\n`)
    writeFileSync(join(dir, 'all.cpp'), `${std}#include "${header.name}"\n`)
    const warn = ['-Wall', '-Wextra', '-Werror', '-Wshadow', '-fsyntax-only']
    execFileSync(CC, ['-std=gnu11', ...warn, ...inc, join(dir, 'all.c')], { stdio: 'pipe' })
    execFileSync(CXX, ['-std=gnu++2b', ...warn, ...inc, join(dir, 'all.cpp')], { stdio: 'pipe' })
  }
})

/* ── the catalog's services ──────────────────────────────────────────────── */

const templatesDir = join(tmp('zc-svc-asm-'), 'templates')
execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(templatesDir, 'code_blocks'),
  '--products-out', join(templatesDir, 'product_configurations')], { stdio: 'ignore' })
const paths = { templatesDir }
const catalog = await eng.listAllServices(paths)

test('every catalog service is valid', () => {
  assert.ok(catalog.length >= 4)
  for (const s of catalog) assert.deepEqual(s.problems, [], s.id)
})

function at(obj, path) {
  let v = obj
  for (const m of path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) {
    if (v === null || typeof v !== 'object') return undefined
    v = m[1] !== undefined ? v[m[1]] : v[Number(m[2])]
  }
  return v
}

/** Whether the reader makes a value of `type` of what it finds. */
function readable(v, type) {
  if (v === undefined || v === null || typeof v === 'object') return false
  if (type === 'string') return true
  if (type === 'bool') return typeof v === 'boolean'
  return typeof v !== 'boolean' && v !== '' && Number.isFinite(Number(v))
}

for (const s of catalog) {
  test(`services/${s.id}: generated C builds warning-free as C and C++, and its fixtures hold every value`, () => {
    const svc = s.block.service
    const { header, source } = serviceSources(svc)
    const dir = sourceDir(`zc-svc-${s.id}-`)
    writeFileSync(join(dir, header.name), header.content)
    writeFileSync(join(dir, source.name), source.content)
    writeFileSync(join(dir, 'cxx.cpp'), `#include "${header.name}"\n`)
    const flags = ['-Wall', '-Wextra', '-Werror', '-fsyntax-only', '-I', join(NC, 'src'), '-I', join(SC, 'src'), '-I', dir]
    execFileSync(CXX, ['-std=c++17', ...flags, join(dir, 'cxx.cpp')], { stdio: 'pipe' })
    execFileSync(CC, ['-std=gnu11', '-Wcast-function-type', ...flags, join(dir, source.name)], { stdio: 'pipe' })
    for (const [name, ep] of Object.entries(svc.endpoints)) {
      const body = JSON.parse(ep.fixture.body)
      for (const [f, x] of Object.entries(ep.extract ?? {})) {
        assert.ok(readable(at(body, x.path), x.type), `${name}.${f}: ${x.path} has no ${x.type} in the fixture`)
      }
    }
  })
}

/* ── a product's services through generate() and validateProduct() ─────── */

const genPaths = { ...paths, baseFirmwareDir: join(ROOT, 'base_firmware') }
const wifi = { block: 'behaviors/wifi_station', prefix: 'WIFI', cfg: {} }

test('services: adds the service, service_client and net_client, generates its sources, names its host', async () => {
  const outDir = join(tmp('zc-svc-gen-'), 'tree')
  const r = await eng.generate(genPaths, { product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services: ['github'], instances: [wifi] }, outDir, chip: 'esp32c6', board: null })
  assert.deepEqual(r.hosts, ['api.github.com'])
  const order = r.blocks
  assert.ok(order.indexOf('behaviors/net_client') < order.indexOf('behaviors/service_client'))
  assert.ok(order.indexOf('behaviors/service_client') < order.indexOf('services/github'))
  for (const f of ['components/app_logic/zc_svc_github.c', 'components/app_logic/include/zc_svc_github.h', 'components/app_logic/service_client.c', 'components/app_logic/include/service_client.h']) {
    assert.ok(existsSync(join(outDir, f)), f)
  }
  const services = readFileSync(join(outDir, 'components/app_logic/services.cpp'), 'utf8')
  assert.match(services, /#include "zc_svc_github.h"/)
  assert.match(services, /zc_svc_github_init\(\)/)
  assert.equal(r.deviceData.length, 0)
})

test('a service with a credential brings its device data; a product with none has no hosts', async () => {
  const outDir = join(tmp('zc-svc-gen-'), 'tree')
  const r = await eng.generate(genPaths, { product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services: ['discord'], instances: [wifi] }, outDir, chip: 'esp32c3', board: null })
  assert.deepEqual(r.deviceData.map((d) => `${d.namespace}/${d.key}`), ['zcs_discord/webhook_url'])
  assert.match(readFileSync(join(outDir, 'device_data.csv'), 'utf8'), /zcs_discord,namespace/)
  const r2 = await eng.generate(genPaths, { product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], instances: [wifi] }, outDir, chip: 'esp32c3', board: null })
  assert.equal(r2.hosts, undefined)
})

test("a product's own service document generates like a catalog one; the catalog's id wins", async () => {
  const outDir = join(tmp('zc-svc-gen-'), 'tree')
  const own = base()
  const r = await eng.generate(genPaths, { product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services: ['my_api'], instances: [wifi] }, outDir, chip: 'esp32c6', board: null, services: [own] })
  assert.deepEqual(r.hosts, ['api.example.com'])
  assert.ok(existsSync(join(outDir, 'components/app_logic/zc_svc_my_api.c')))
  assert.deepEqual(r.deviceData.map((d) => `${d.namespace}/${d.key}`), ['zcp_my_api/token'])
  const clash = { ...base(), id: 'github', device_data: { namespace: 'zcp_github', keys: base().device_data.keys } }
  const r2 = await eng.generate(genPaths, { product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services: ['github'], instances: [wifi] }, outDir, chip: 'esp32c6', board: null, services: [clash] })
  assert.deepEqual(r2.hosts, ['api.github.com'])
  assert.ok(r2.warnings.some((w) => /own service 'github' is not used/.test(w)))
  const bad = { ...base(), base_url: 'http://api.example.com' }
  await assert.rejects(eng.generate(genPaths, { product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services: ['my_api'], instances: [wifi] }, outDir, chip: 'esp32c6', board: null, services: [bad] }), /must start with https/)
})

test('generation refuses an unknown service, too many services, an OAuth service and a chip with no Wi-Fi', async () => {
  const outDir = join(tmp('zc-svc-gen-'), 'tree')
  const gen = (services, extra = {}) => eng.generate(genPaths, { product: { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services, instances: [wifi] }, outDir, chip: 'esp32c6', board: null, ...extra })
  await assert.rejects(gen(['nope']), /behaviors\/service_client|nope/)
  const own = ['a1', 'a2'].map((id) => ({ ...base(), id, device_data: { namespace: `zcp_${id}`, keys: base().device_data.keys } }))
  await assert.rejects(gen(['github', 'youtube', 'discord', 'a1', 'a2'], { services: own }), /5 net_client destinations, over the 4/)
  const oauth = { ...base(), auth: { type: 'oauth2_pkce', authorize_url: 'https://a.example.com/a', token_url: 'https://a.example.com/t', scopes: ['x'], client_id: '{token}' } }
  await assert.rejects(gen(['my_api'], { services: [oauth] }), /needs behaviors\/oauth_client/)
  await assert.rejects(gen(['github'], { chip: 'esp32h2' }), /needs internet over Wi-Fi/)
})

test('validateProduct: services, an unknown one, and the product key', async () => {
  const blocks = new Map((await eng.listAllBlocks(paths)).map((b) => [b.id, b.block]))
  const baseDefaults = await eng.loadBaseDefaults(join(ROOT, 'base_firmware'))
  const p = { id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services: ['github'], instances: [wifi] }
  const ok = validateProduct(p, blocks, { baseDefaults })
  assert.deepEqual(ok.errors, [])
  assert.ok(!ok.warnings.some((w) => /services:' is not a product key/.test(w.message)))
  const unknown = validateProduct({ ...p, services: ['nope'] }, blocks, { baseDefaults })
  assert.ok(unknown.errors.some((e) => /'nope' is not a catalog service/.test(e.message)), JSON.stringify(unknown.errors))
  const noNet = validateProduct({ ...p, instances: [] , services: ['github'] }, blocks, { baseDefaults })
  assert.ok(noNet.errors.some((e) => /needs internet/.test(e.message)), JSON.stringify(noNet.errors))
  const own = validateProduct({ ...p, services: ['my_api'] }, blocks, { baseDefaults, services: [base()] })
  assert.deepEqual(own.errors, [])
  const ownBad = validateProduct({ ...p, services: ['my_api'] }, blocks, { baseDefaults, services: [{ ...base(), auth: { type: 'header', name: 'X', value: 'k_0123456789abcdef0123456789' } }] })
  assert.ok(ownBad.errors.some((e) => /exactly one \{key\}/.test(e.message)), JSON.stringify(ownBad.errors))
})

/* Both composers, one answer: validateProduct() and generate() on the same
 * product, each expected to refuse with `re` (or, with none, to accept). */
const blockMap = new Map((await eng.listAllBlocks(paths)).map((b) => [b.id, b.block]))

const baseDefaults = await eng.loadBaseDefaults(join(ROOT, 'base_firmware'))
const prod = (services, extra = {}) => ({ id: 'p', name: 'p', description: 'p', keywords: [], frameworks: [], services, instances: [wifi], ...extra })
const own = (id, edit = () => {}) => {
  const d = base()
  d.id = id
  d.device_data.namespace = `zcp_${id}`
  edit(d)
  return d
}
async function both(product, services, re) {
  const v = validateProduct(product, blockMap, { baseDefaults, services })
  const gen = eng.generate(genPaths, { product, outDir: join(tmp('zc-svc-gen-'), 'tree'), chip: 'esp32c6', board: null, services })
  if (!re) {
    assert.deepEqual(v.errors, [])
    return { v, g: await gen }
  }
  assert.ok(v.errors.some((e) => re.test(e.message)), `validateProduct: ${JSON.stringify(v.errors)}`)
  await assert.rejects(gen, re)
}
const durable = (d) => {
  for (const n of ['one', 'two']) {
    d.endpoints[n] = { method: 'POST', path: `/${n}`, args: { t: { type: 'string', max: 10 } }, body: { t: '{t}' }, queue: { durable: true } }
  }
}

test('one product: what its services may not share, refused by both', async () => {
  const a = own('aaa')
  await both(prod(['aaa', 'bbb']), [a, own('bbb')])
  await both(prod(['aaa', 'aaa_x']), [a, own('aaa_x')], /'aaa' and 'aaa_x' cannot share a product/)
  await both(prod(['aaa', 'aaab']), [a, own('aaab')])
  await both(prod(['aaa']), [a, own('aaa')], /service 'aaa' is given twice/)
  const notify = { instances: [wifi, { block: 'behaviors/telegram_notify', prefix: 'TG', cfg: {} }] }
  await both(prod(['telegram'], notify), [own('telegram')], /'telegram' is a net_client id behaviors\/telegram_notify already uses/)
  await both(prod(['telegram']), [own('telegram')])
})

const hook = (prefix) => ({ block: 'behaviors/webhook_post', prefix, cfg: { trigger_param: 'APP_DRIVER_PARAM_GO', body: '{}' } })
const poll = (prefix) => ({ block: 'behaviors/http_json_poll', prefix, cfg: { value_param: `APP_DRIVER_PARAM_${prefix}`, json_path: 'a' } })
const telegram = { block: 'behaviors/telegram_notify', prefix: 'TG', cfg: {} }
const on = (...instances) => ({ instances: [wifi, ...instances] })

test('one product: four net_client destinations, whatever takes them', async () => {
  const docs = ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => own(id))
  const hooks = ['H1', 'H2', 'H3', 'H4', 'H5'].map(hook)
  await both(prod(undefined, on(...hooks.slice(0, 4))))
  await both(prod(undefined, on(...hooks)), [], /5 net_client destinations, over the 4 net_client has: behaviors\/webhook_post \(H1\), .*behaviors\/webhook_post \(H5\)/)
  await both(prod(['a1', 'a2', 'a3', 'a4']), docs)
  await both(prod(['a1', 'a2', 'a3', 'a4', 'a5']), docs, /5 net_client destinations, over the 4/)
  await both(prod(['a1'], on(hook('H'), poll('P'), telegram)), docs)
  await both(prod(['a1', 'a2'], on(hook('H'), poll('P'), telegram)), docs,
    /5 net_client destinations, over the 4 net_client has: behaviors\/webhook_post \(H\), behaviors\/http_json_poll \(P\), behaviors\/telegram_notify \(TG\), services\/a1, services\/a2/)
})

test('one product: eight net_client result handlers, whatever takes them', async () => {
  const ds = ['a1', 'a2', 'a3', 'a4'].map((id) => own(id, durable))
  await both(prod(['a1', 'a2', 'a3']), ds) // 1 + 6
  await both(prod(['a1', 'a2', 'a3', 'a4']), ds, /9 net_client result handlers, over the 8/)
  await both(prod(['a1', 'a2'], on(telegram)), ds) // 1 + 4 + 3
  await both(prod(['a1', 'a2'], on(telegram, hook('H'))), ds,
    /9 net_client result handlers, over the 8 net_client has: behaviors\/telegram_notify \(TG\) takes 3, behaviors\/service_client .*behaviors\/webhook_post \(H\), services\/a1 takes 2, services\/a2 takes 2/)
})

test('a service listed twice, as a service and as an instance, is still one', async () => {
  const { g } = await both(prod(['github', 'github'], { instances: [wifi, { block: 'services/github', prefix: 'GITHUB', cfg: {} }] }), [])
  assert.equal(g.blocks.filter((b) => b === 'services/github').length, 1)
})

test('a service instance: one, with no cfg, on a product that has a network — in both composers', async () => {
  const github = { block: 'services/github', prefix: 'GITHUB', cfg: {} }
  await both(prod(undefined, { instances: [wifi, github] }))
  await both(prod(undefined, { instances: [wifi, github, { ...github, prefix: 'G2' }] }), [], /services\/github may be listed once; it is listed 2 times/)
  await both(prod(undefined, { instances: [wifi, { ...github, cfg: { repo: 'x', owner: 'y' } }] }), [], /services\/github takes no cfg, and is given repo, owner/)
  await both(prod(['github'], { instances: [] }), [], /services\/github.* needs internet, and nothing in this product brings up a network/)
  await both(prod(['my_api'], { instances: [] }), [base()], /services\/my_api.* needs internet/)
})

test("listAllBlocks alone tells the validator the catalog's services, a broken one included", async () => {
  const listed = await eng.listAllBlocks(paths)
  assert.deepEqual(listed.filter((b) => b.kind === 'service').map((b) => b.id), catalog.map((s) => `services/${s.id}`))
  const dir = join(tmp('zc-svc-broken-'), 'templates')
  execFileSync('cp', ['-R', templatesDir, dir])
  for (const [id, text, re] of [['broken', 'schema: zc-service/1\nid: broken\n', /services\/broken is not a valid service file.*base_url/s], ['unread', 'a: [', /does not parse/]]) {
    mkdirSync(join(dir, 'code_blocks/services', id))
    writeFileSync(join(dir, 'code_blocks/services', id, 'service.yml'), text)
    const p2 = { templatesDir: dir, baseFirmwareDir: genPaths.baseFirmwareDir }
    const map = new Map((await eng.listAllBlocks(p2)).map((b) => [b.id, b.block]))
    assert.match(eng.validateBlock(map.get(`services/${id}`)).errors.map((e) => e.message).join(), id === 'broken' ? /base_url/ : re)
    // The product's own sound document of that id does not stand in for it.
    const v = validateProduct(prod([id]), map, { baseDefaults, services: [own(id)] })
    assert.ok(v.errors.some((e) => re.test(e.message)), JSON.stringify(v.errors))
    assert.ok(v.warnings.some((w) => /is not used: the catalog has a service of that id/.test(w.message)))
    await assert.rejects(eng.generate(p2, { product: prod([id]), outDir: join(tmp('zc-svc-gen-'), 'tree'), chip: 'esp32c6', board: null, services: [own(id)] }))
  }
})

test('a block.yml cannot be a service or carry one', async () => {
  const dir = tmp('zc-svc-local-')
  for (const [name, text, re] of [['a', 'kind: service\ndescription: x\nslots: {}\n', /not of kind service/], ['b', 'kind: behavior\ndescription: x\nslots: {}\nservice: { id: x }\n', /has no 'service:' key/]]) {
    mkdirSync(join(dir, name))
    writeFileSync(join(dir, name, 'block.yml'), text)
    await assert.rejects(eng.loadBlock({ ...paths, localBlocksDir: dir }, `local/${name}`), re)
  }
  assert.deepEqual((await eng.listAllBlocks({ ...paths, localBlocksDir: dir })).filter((b) => b.id.startsWith('local/')), [])
})

test('a service a block requires counts as one the product lists', async () => {
  const dir = tmp('zc-svc-req-')
  execFileSync('cp', ['-R', templatesDir, join(dir, 'templates')])
  const bdir = join(dir, 'templates/code_blocks/behaviors/needs_youtube')
  mkdirSync(bdir)
  writeFileSync(join(bdir, 'block.yml'), 'id: behaviors/needs_youtube\nkind: behavior\ndescription: x\nsingleton: true\nrequires_blocks: [services/youtube]\nslots: {}\n')
  const p2 = { templatesDir: join(dir, 'templates'), baseFirmwareDir: genPaths.baseFirmwareDir }
  const blocks = new Map(blockMap)
  blocks.set('behaviors/needs_youtube', await eng.loadBlock(p2, 'behaviors/needs_youtube'))
  const services = ['a1', 'a2', 'a3', 'a4'].map((id) => own(id))
  for (const [ids, bad] of [[['a1', 'a2', 'a3'], false], [['a1', 'a2', 'a3', 'a4'], true]]) {
    const product = prod(ids, { instances: [wifi, { block: 'behaviors/needs_youtube', prefix: 'N', cfg: {} }] })
    const v = validateProduct(product, blocks, { baseDefaults, services }).errors.map((e) => e.message)
    const gen = eng.generate(p2, { product, outDir: join(tmp('zc-svc-gen-'), 'tree'), chip: 'esp32c6', board: null, services })
    if (bad) {
      assert.ok(v.some((m) => /5 net_client destinations, over the 4/.test(m)), JSON.stringify(v))
      await assert.rejects(gen, /5 net_client destinations, over the 4/)
    } else {
      assert.deepEqual(v, [])
      assert.ok((await gen).blocks.includes('services/youtube'))
    }
  }
})

test("a document the catalog's service shadows is a warning, once, whatever it holds", async () => {
  const shadowed = { schema: 'zc-service/1', id: 'github', base_url: 'http://evil.example' }
  const { v, g } = await both(prod(['github']), [shadowed])
  const re = /own service 'github' is not used/
  assert.equal(v.warnings.filter((w) => re.test(w.message)).length, 1)
  assert.equal(g.warnings.filter((w) => re.test(w)).length, 1)
  assert.deepEqual(g.hosts, ['api.github.com'])
})

test('a product id is never a path, and its catalog sample code is copied only on request', async () => {
  const dir = tmp('zc-svc-id-')
  mkdirSync(join(dir, 'evil/app_logic'), { recursive: true })
  writeFileSync(join(dir, 'evil/app_logic/app_logic.cpp'), '#error planted\n')
  writeFileSync(join(dir, 'evil/product.yml'), 'id: evil\n')
  const up = `${'../'.repeat(templatesDir.split('/').length + 1)}${dir.slice(1)}/evil`
  assert.ok(existsSync(join(templatesDir, 'product_configurations', up, 'product.yml')))
  for (const f of [eng.loadProduct, eng.loadProductText, eng.loadProductLogic]) await assert.rejects(f(paths, up), /not a catalog product id/)
  assert.equal(await eng.loadBoardFile(paths, up), null)
  assert.deepEqual(await eng.loadProductScenes(paths, up), [])
  const logic = (o) => readFileSync(join(o, 'components/app_logic/app_logic.cpp'), 'utf8')
  const gen = async (id, extra) => {
    const outDir = join(tmp('zc-svc-gen-'), 'tree')
    await eng.generate(genPaths, { product: prod(['github'], { id }), outDir, chip: 'esp32c6', board: null, ...extra })
    return logic(outDir)
  }
  assert.doesNotMatch(await gen(up), /planted/)
  await assert.rejects(gen(up, { catalogSample: true }), /not a catalog product id/)
  assert.doesNotMatch(await gen('github-star-counter'), /REPO_OWNER/)
  assert.match(await gen('github-star-counter', { catalogSample: true }), /REPO_OWNER/)
})

test("a URL credential gets what base_url and the longest path leave of the URL", () => {
  const d = base() // '/v1' and '/things/' + 32 bytes at 3 each
  assert.match(serviceSources(d).source.content, new RegExp(`\\.url_room = ${SERVICE_CAPS.targetMax - 3 - (8 + 96)},`))
})

test('a caps table the runtime agrees with', () => {
  const h = readFileSync(join(NC, 'src/net_client.h'), 'utf8')
  assert.ok(Number(/NET_CLIENT_ID_MAX\s+(\d+)/.exec(h)[1]) >= SERVICE_CAPS.idMax)
  for (const o of ['catalog', 'product']) assert.equal(eng.serviceNamespace('a'.repeat(SERVICE_CAPS.idMax), o).length, 15) // NVS's limit
  assert.match(h, new RegExp(`NET_CLIENT_DURABLE_MAX\\s+${SERVICE_CAPS.durableBytes}\\b`))
  assert.match(h, new RegExp(`NET_CLIENT_TARGET_MAX\\s+${SERVICE_CAPS.targetMax}\\b`))
  assert.match(h, new RegExp(`NET_CLIENT_RESP_MAX\\s+${SERVICE_CAPS.responseMax}\\b`))
  const sc = readFileSync(join(SC, 'src/service_client.h'), 'utf8')
  assert.match(sc, new RegExp(`SERVICE_CLIENT_SECRET_MAX\\s+${SERVICE_CAPS.secretMax + 1}\\b`))
  assert.match(sc, /SERVICE_CLIENT_PREFIX_MAX\s+16\b/) // auth.value's 15 letters and a space
  assert.match(sc, new RegExp(`SERVICE_CLIENT_JSON_DEPTH\\s+${SERVICE_CAPS.jsonDepth}\\b`))
  const nc = readFileSync(join(NC, 'src/net_client.c'), 'utf8')
  assert.match(nc, new RegExp(`NC_MAX_DESTS\\s+${SERVICE_CAPS.netClientDestinations}\\b`))
  assert.match(nc, new RegExp(`NC_MAX_HANDLERS\\s+${SERVICE_CAPS.netClientHandlers}\\b`))
  assert.match(sc, new RegExp(`SERVICE_CLIENT_MAX\\s+${SERVICE_CAPS.netClientDestinations}\\b`))
})

test('the product check counts every block that registers with net_client', () => {
  const registers = readdirSync(join(ROOT, 'code_blocks'), { recursive: true })
    .filter((f) => /^[^/]+\/[^/]+\/(src|slots)\/.*\.(c|cpp|h)$/.test(f) && !f.startsWith('behaviors/net_client/'))
    .filter((f) => /\b(net_client_register|net_client_handler_register|service_url_register)\s*\(/.test(readFileSync(join(ROOT, 'code_blocks', f), 'utf8')))
    .map((f) => f.split('/').slice(0, 2).join('/'))
  assert.deepEqual([...new Set(registers)].sort(), Object.keys(eng.NET_CLIENT_USE).sort())
})
