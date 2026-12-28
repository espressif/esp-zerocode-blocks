// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// behaviors/http_json_poll: the period handed to app_driver_poll_every is
// interval_s in milliseconds, held to 10 s at least and to what 32 bits of
// milliseconds can carry. The generated init lines are compiled and run with
// a stand-in for the timer, for a small, an ordinary and a wrapping value.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const CC = process.env.CC ?? 'cc'

const work = mkdtempSync(join(tmpdir(), 'zc-jp-'))
const templatesDir = join(work, 'templates')
execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(templatesDir, 'code_blocks'),
  '--products-out', join(templatesDir, 'product_configurations')], { stdio: 'ignore' })
const paths = { templatesDir, baseFirmwareDir: join(ROOT, 'base_firmware') }

async function periodMs(intervalS) {
  const product = {
    id: 'jp-probe', name: 'probe', frameworks: [],
    instances: [
      { block: 'behaviors/wifi_station', prefix: 'WIFI', cfg: {} },
      { block: 'behaviors/http_json_poll', prefix: 'OUT', cfg: { value_param: 'APP_DRIVER_PARAM_OUT', json_path: 'a', interval_s: intervalS } },
    ],
  }
  const outDir = join(work, `tree-${intervalS}`)
  await eng.generate(paths, { product, outDir, chip: 'esp32c6' })
  const logic = join(outDir, 'components/app_logic')
  const text = readdirSync(logic).filter((n) => n.endsWith('.cpp')).map((n) => readFileSync(join(logic, n), 'utf8')).join('\n')
  const m = text.match(/const uint32_t interval_s = [^;]+;[\s\S]*?app_driver_poll_every\([^;]+;/)
  assert.ok(m, 'the generated init registers a poll')
  const c = join(work, `p-${intervalS}.c`)
  writeFileSync(c, `#include <stdint.h>
#include <stdio.h>
#include <stddef.h>
typedef int esp_err_t;
static void out_poll_now(void *arg) { (void)arg; }
static esp_err_t app_driver_poll_every(void (*fn)(void *), void *arg, uint32_t period_ms) { (void)fn; (void)arg; printf("%u", (unsigned)period_ms); return 0; }
int main(void) { ${m[0]} return err; }
`)
  execFileSync(CC, ['-std=gnu11', '-o', `${c}.out`, c], { stdio: 'pipe' })
  return Number(execFileSync(`${c}.out`).toString())
}

test('http_json_poll: the poll period is interval_s, never under 10 s and never wrapped', async () => {
  assert.equal(await periodMs(300), 300_000)
  assert.equal(await periodMs(1), 10_000)
  // 4294968 s is 4294968000 ms: one more than 32 bits hold, which wrapped to 704 ms.
  assert.equal(await periodMs(4294968), 4_000_000_000)
})
