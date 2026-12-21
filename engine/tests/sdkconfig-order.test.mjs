#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The product's keys in sdkconfig.defaults: what a framework rule derives, then
 * sdkconfig_fragments, then extra_sdkconfig, each key at the place it was LAST
 * set. IDF takes the last line, so for two members of one Kconfig choice the
 * one written later wins: a key the product overrides must move after every
 * key set before it, or a sibling set earlier still beats it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { generate } = await import(join(ROOT, 'engine/dist/index.js'))

const FW = {
  id: 'frameworks/fx_main', kind: 'framework', description: 'fx',
  with_frameworks: [{ any: ['fx_peer'], extra_sdkconfig: { CONFIG_FX_FIRST: 'n', CONFIG_FX_SECOND: 'y' } }],
}
const PEER = { id: 'frameworks/fx_peer', kind: 'framework', description: 'peer' }
const FRAG = {
  id: 'sdkconfig-fragments/fx_frag', kind: 'sdkconfig_fragment', description: 'frag',
  sdkconfig: { CONFIG_FX_A: 'y', CONFIG_FX_B: 'y' },
}

function scaffold(t) {
  const root = mkdtempSync(join(tmpdir(), 'zc-order-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'base_firmware')
  mkdirSync(join(base, 'main'), { recursive: true })
  writeFileSync(join(base, 'main/app_main.cpp'), '{{main_includes}}\nvoid app_main(void) {\n{{main_init}}\n}\n')
  writeFileSync(join(base, 'main/idf_component.yml'), 'dependencies: {}\n')
  writeFileSync(join(base, 'sdkconfig.defaults'), '# base\n')
  const templates = join(root, 'templates')
  mkdirSync(join(templates, 'product_configurations'), { recursive: true })
  for (const b of [FW, PEER, FRAG]) {
    mkdirSync(join(templates, 'code_blocks', b.id), { recursive: true })
    writeFileSync(join(templates, 'code_blocks', b.id, 'block.yml'), JSON.stringify(b, null, 2))
  }
  return { paths: { templatesDir: templates, baseFirmwareDir: base }, outDir: join(root, 'out') }
}

const product = (over) => ({ id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks: ['fx_main', 'fx_peer'], instances: [], ...over })
const lines = (outDir) => readFileSync(join(outDir, 'sdkconfig.defaults'), 'utf-8').split('\n')
const at = (ls, key) => ls.findLastIndex((l) => l.startsWith(`${key}=`))

test('a key the product overrides lands after every key a rule derived', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product: product({ extra_sdkconfig: { CONFIG_FX_FIRST: 'y' } }), board: null, chip: 'esp32c6', outDir })
  const ls = lines(outDir)
  assert.ok(ls.includes('CONFIG_FX_FIRST=y') && !ls.includes('CONFIG_FX_FIRST=n'))
  assert.ok(at(ls, 'CONFIG_FX_FIRST') > at(ls, 'CONFIG_FX_SECOND'), 'the product key is written after the rule\'s later key')
})

test('extra_sdkconfig overriding a fragment key moves it after the fragment\'s later keys', async (t) => {
  const { paths, outDir } = scaffold(t)
  await generate(paths, { product: product({ sdkconfig_fragments: ['fx_frag'], extra_sdkconfig: { CONFIG_FX_A: 'n' } }), board: null, chip: 'esp32c6', outDir })
  const ls = lines(outDir)
  assert.ok(at(ls, 'CONFIG_FX_A') > at(ls, 'CONFIG_FX_B'))
  assert.ok(ls.includes('CONFIG_FX_A=n') && !ls.includes('CONFIG_FX_A=y'))
})

test('a fragment key beats what a rule derived for it', async (t) => {
  const { paths, outDir } = scaffold(t)
  const frag = { ...FRAG, sdkconfig: { CONFIG_FX_FIRST: 'y' } }
  writeFileSync(join(paths.templatesDir, 'code_blocks', FRAG.id, 'block.yml'), JSON.stringify(frag, null, 2))
  await generate(paths, { product: product({ sdkconfig_fragments: ['fx_frag'] }), board: null, chip: 'esp32c6', outDir })
  const ls = lines(outDir)
  assert.ok(ls.includes('CONFIG_FX_FIRST=y') && !ls.includes('CONFIG_FX_FIRST=n'))
  assert.ok(at(ls, 'CONFIG_FX_FIRST') > at(ls, 'CONFIG_FX_SECOND'))
})
