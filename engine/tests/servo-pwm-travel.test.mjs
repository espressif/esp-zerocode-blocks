// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * drivers/servo_pwm turns 0-180 degrees into the pulse a hobby servo's full
 * travel takes (500-2500 us by default), not the 1-2 ms that moves an SG90
 * through only its middle half. The two ends are params, so a product with a
 * servo that wants another range sets them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'zc-servo-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tpl = join(root, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware') }
  let n = 0
  return async (servoCfg) => {
    const outDir = join(root, `out-${n++}`)
    const product = {
      id: 'servo-travel-test', name: 'Gate', description: 'test', frameworks: ['matter'],
      instances: [
        { block: 'drivers/servo_pwm', prefix: 'SERVO',
          cfg: { gpio: 6, position_param: 'APP_DRIVER_PARAM_BRIGHTNESS', ...servoCfg } },
        { block: 'device_types/dimmable_light', prefix: 'SERVO',
          cfg: { power_param: 'APP_DRIVER_PARAM_POWER', brightness_param: 'APP_DRIVER_PARAM_BRIGHTNESS' } },
      ],
      product_metadata: { vendor_name: 'ZeroCode AI', product_name: 'Gate' },
    }
    await eng.generate(paths, { product, board: null, outDir, chip: 'esp32c6' })
    return readFileSync(join(outDir, 'components/app_config/include/app_config.h'), 'utf8')
  }
}

const MACRO = '(((SERVO_SERVO_MIN_PULSE_US + ((uint32_t)(deg) * ' +
  '(SERVO_SERVO_MAX_PULSE_US - SERVO_SERVO_MIN_PULSE_US)) / 180U) * 16384U + 10000U) / 20000U)'

/** The pulse and the LEDC duty (14-bit, 20 ms period) the generated macro gives an angle. */
function dutyFor(header, deg) {
  const num = (name) => Number(header.match(new RegExp(`#define ${name}\\s+(\\d+)`))[1])
  const [min, max] = [num('SERVO_SERVO_MIN_PULSE_US'), num('SERVO_SERVO_MAX_PULSE_US')]
  assert.equal(header.match(/#define SERVO_SERVO_DUTY_FOR_DEG\(deg\)\s+(.*)/)[1], MACRO)
  // The macro above, with C's truncating unsigned division.
  const us = min + Math.trunc((deg * (max - min)) / 180)
  return { us, duty: Math.trunc((us * 16384 + 10000) / 20000) }
}

test('0-180 degrees spans 500-2500 us by default', async (t) => {
  const header = await setup(t)({})
  assert.deepEqual(dutyFor(header, 0), { us: 500, duty: 410 })
  assert.deepEqual(dutyFor(header, 90), { us: 1500, duty: 1229 })
  assert.deepEqual(dutyFor(header, 180), { us: 2500, duty: 2048 })
})

test('a product sets its own pulse ends', async (t) => {
  const header = await setup(t)({ min_pulse_us: 1000, max_pulse_us: 2000 })
  assert.deepEqual(dutyFor(header, 0), { us: 1000, duty: 819 })
  assert.deepEqual(dutyFor(header, 180), { us: 2000, duty: 1638 })
})
