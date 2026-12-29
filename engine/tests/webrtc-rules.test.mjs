// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// frameworks/webrtc's composition rules, read from its block.yml: beside voice
// the stream is video only (both would open the board's microphone), and a
// product's own CONFIG_APP_WEBRTC_AUDIO still wins.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

const block = (name) => ({
  ...parse(readFileSync(join(ROOT, 'code_blocks/frameworks', name, 'block.yml'), 'utf-8')),
  id: `frameworks/${name}`, kind: 'framework',
})
const fw = new Map(['vision', 'webrtc', 'audio'].map((n) => [n, block(n)]))
const product = (frameworks, extra) => ({
  id: 'p', name: 'p', description: 'p', frameworks, instances: [], ...(extra ? { extra_sdkconfig: extra } : {}),
})

test('beside voice, webrtc streams video only', () => {
  const out = eng.applyFrameworkRules(product(['vision', 'webrtc', 'audio']), fw)
  assert.equal(out.derived_sdkconfig?.CONFIG_APP_WEBRTC_AUDIO, 'n')
})

test('without voice, webrtc keeps its audio track', () => {
  const out = eng.applyFrameworkRules(product(['vision', 'webrtc']), fw)
  assert.equal(out.derived_sdkconfig?.CONFIG_APP_WEBRTC_AUDIO, undefined)
})

test('webrtc inits after vision, whatever order the product lists', () => {
  const out = eng.applyFrameworkRules(product(['webrtc', 'vision']), fw)
  assert.deepEqual(out.frameworks, ['vision', 'webrtc'])
})

test('webrtc tells the owner what leaves the device and that nothing on it shows a viewer', () => {
  // vision's privacy fact promises pictures leave only through a streaming
  // framework; the streaming framework is where a spec learns what that means.
  const privacy = fw.get('webrtc').facts?.privacy ?? ''
  assert.match(privacy, /leave/)
  assert.match(privacy, /no sign|nothing on the device shows/i)
})
