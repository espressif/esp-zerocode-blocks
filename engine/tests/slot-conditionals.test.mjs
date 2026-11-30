#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Slot conditionals: `{{#if cfg.x}}` keeps its text while the param is set;
 * `{{#if cfg.x == word}}` / `!= word` tests an enum, so one param can pick a
 * whole slot (behaviors/display_widget: a card or not).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const fill = (tpl, cfg) => eng.__substituteForTest(tpl, { prefix: 'W', prefix_lc: 'w', cfg })

test('an enum param picks a whole slot with == and !=', () => {
  const tpl = '{{#if cfg.place == card}}C{{/if}}{{#if cfg.place != card}}L{{/if}}'
  assert.equal(fill(tpl, { place: 'card' }), 'C')
  assert.equal(fill(tpl, { place: 'anchored' }), 'L')
  // An unset param equals no word.
  assert.equal(fill(tpl, {}), 'L')
})

test('a bare param is still tested for being set', () => {
  const tpl = '{{#if cfg.text}}T{{/if}}'
  assert.equal(fill(tpl, { text: 'x' }), 'T')
  assert.equal(fill(tpl, { text: '' }), '')
  assert.equal(fill(tpl, { text: '0' }), '')
})
