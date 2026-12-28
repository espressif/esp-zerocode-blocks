// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// The scan for a pasted credential. Every token here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { looksLikeCredential, namesCredential, validateService } = await import(join(ROOT, 'engine/dist/index.js'))

test('a token is known by its lead', () => {
  for (const t of ['ghp_aaaaaaaaaaaaaaaaaaaa', 'Use the key sk-aaaaaaaaaaaa for this.', '/x/AKIAAAAAAAAAAAAAAAAA/y', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.']) assert.equal(looksLikeCredential(t), true, t)
  for (const t of ['?daily=precipitation_probability_max', '/v1/task-sk-list', 'https://api.example.com/v1', 'application/vnd.github.v3.raw+json']) assert.equal(looksLikeCredential(t), false, t)
})

test('names that carry a credential, and names that only sound like it', () => {
  for (const n of ['token', 'key', 'api_key', 'apiKey', 'X-Auth-Token', 'accessToken', 'Authorization', 'client_secret', 'password', 'Cookie']) assert.equal(namesCredential(n), true, n)
  for (const n of ['keyword', 'author', 'sort_key', 'pageToken', 'max_tokens', 'monkey', 'latitude']) assert.equal(namesCredential(n), false, n)
})

/** Every string field of a service document, each with a way to put text in it. */
const TOKEN = 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
function doc() {
  return {
    schema: 'zc-service/1', id: 'scan', name: 'Scan', description: 'Scans.', base_url: 'https://api.example.com/v1',
    auth: { type: 'url_secret', value: '{hook}', after: '/hooks/' },
    device_data: { namespace: 'zcp_scan', keys: [{ key: 'hook', encoding: 'string', label: 'Hook' }, { key: 'region', encoding: 'string', default: 'eu', label: 'Region' }] },
    headers: { 'X-Client': 'zerocode' },
    responses: [{ status: 429, body: 'slow', verdict: 'retry', retry_after: { path: 'retry.after' } }],
    endpoints: {
      send: {
        description: 'Sends.', method: 'POST', path: '/send?mode=a', args: { text: { type: 'string', max: 10, description: 'Text.' } }, body: { text: '{text}' },
        extract: { label: { path: 'a.b', type: 'string', max: 60, description: 'A label.' } },
        test: true, fixture: { status: 200, body: '{"a":{"b":"x"}}' },
      },
    },
    facts: { delivery: 'Sent once.' },
  }
}
const FIELDS = [
  [['name']], [['description']], [['base_url'], 'https://api.example.com/'], [['auth', 'after']], [['device_data', 'keys', 0, 'label']], [['device_data', 'keys', 1, 'default']],
  [['headers', 'X-Client']], [['responses', 0, 'body']], [['responses', 0, 'retry_after', 'path']], [['endpoints', 'send', 'description']], [['endpoints', 'send', 'path'], '/x/'],
  [['endpoints', 'send', 'args', 'text', 'description']], [['endpoints', 'send', 'extract', 'label', 'path']],
  [['endpoints', 'send', 'extract', 'label', 'description']],
  [['endpoints', 'send', 'fixture', 'body']], [['facts', 'delivery']],
]

test('every field of a service file is scanned, and no message repeats what was found', () => {
  assert.deepEqual(validateService(doc(), { origin: 'product' }), [])
  for (const [path, lead = ''] of FIELDS) {
    const d = doc()
    let o = d
    for (const k of path.slice(0, -1)) o = o[k]
    o[path.at(-1)] = `${lead}${TOKEN}`
    const said = validateService(d, { origin: 'product' }).filter((p) => /looks like a credential/.test(p))
    assert.equal(said.length, 1, path.join('.'))
    assert.ok(said[0].startsWith(path.join('.')) && !said[0].includes('ghp_'), said[0])
  }
  for (const [at, set] of [['endpoints.send.body', (d) => { d.endpoints.send.body[TOKEN] = 'x' }], ['headers', (d) => { d.headers[TOKEN.replace('_', '-')] = 'x'; d.headers['xoxb-1234567890'] = 'x' }], ['facts', (d) => { d.facts[TOKEN] = 'x' }]]) {
    const d = doc()
    set(d)
    assert.ok(validateService(d, { origin: 'product' }).some((p) => p.startsWith(`a key of ${at} looks like a credential`)), at)
  }
})
