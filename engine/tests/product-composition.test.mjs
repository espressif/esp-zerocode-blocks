#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * What lets a product be composition instead of edits to generated files:
 * a param `pattern` refuses a value pasted into C that is not what the block
 * allows, at validation.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate, validateProduct } = await import(join(ROOT, 'engine/dist/index.js'))

const GATE = {
  id: 'behaviors/fx_gate', kind: 'behavior', description: 'a gate',
  params: { expr: { type: 'string', default: 'A', pattern: '^[ABCD!&|() ]+$' } },
}
// Named so the engine files them in two different app_logic parts (console, diagnostics).
const BEHAVE = (id) => ({ id, kind: 'behavior', description: id, slots: { logic_init: `/* ${id} */` } })
const BLOCKS = new Map([GATE, BEHAVE('behaviors/console_fx'), BEHAVE('behaviors/boot_fx')].map((b) => [b.id, b]))

const product = (instances, over = {}) => ({
  id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: [], instances, ...over,
})
const errs = (p) => validateProduct(p, BLOCKS).errors.map((e) => e.message)

/* ── param pattern ───────────────────────────────────────────────────── */

test('a param value outside its pattern is refused; one inside passes', () => {
  const p = (expr) => product([{ block: 'behaviors/fx_gate', prefix: 'G', cfg: { expr } }])
  assert.deepEqual(errs(p('A || (B && C)')).filter((m) => /does not match/.test(m)), [])
  assert.match(errs(p('A); abort(); (B')).find((m) => /does not match/.test(m)) ?? '', /cfg\.expr='A\); abort\(\); \(B' does not match/)
})
