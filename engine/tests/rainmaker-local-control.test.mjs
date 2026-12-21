// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * frameworks/rainmaker turns local control on for every product, and a product
 * that cannot spare the flash turns it off with the one key its facts name:
 * the product's extra_sdkconfig wins, so the generated tree ends with it off.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const KEY = 'CONFIG_ESP_RMAKER_LOCAL_CTRL_AUTO_ENABLE'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'zc-rmlc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tpl = join(root, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }
  let n = 0
  return async (product) => {
    const outDir = join(root, `out-${n++}`)
    await eng.generate(paths, { product, board: null, outDir, chip: 'esp32c6' })
    return readFileSync(join(outDir, 'sdkconfig.defaults'), 'utf8')
  }
}

const PLUG = {
  id: 'local-control-test', name: 'Plug', description: 'test', frameworks: ['rainmaker'],
  instances: [
    { block: 'drivers/relay', prefix: 'APP', cfg: { gpio: 7, active_level: 1, param_id: 'APP_DRIVER_PARAM_POWER' } },
    { block: 'device_types/smart_plug', prefix: 'PLUG', cfg: { label: 'Plug' } },
  ],
}

/* What IDF ends up with: the last assignment of the key. */
const last = (cfg, key) => [...cfg.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].map((m) => m[1].replace(/"/g, '')).at(-1)

test('local control is on by default, and the key the facts name turns it off', async (t) => {
  const facts = YAML.parse(readFileSync(join(ROOT, 'code_blocks/frameworks/rainmaker/block.yml'), 'utf8')).facts
  assert.match(facts.local_control_off, new RegExp(`${KEY}: n`))
  assert.match(facts.local_control_code, /until a factory reset/)
  const gen = setup(t)
  assert.equal(last(await gen(PLUG), KEY), 'y')
  assert.equal(last(await gen({ ...PLUG, extra_sdkconfig: { [KEY]: 'n' } }), KEY), 'n')
})
