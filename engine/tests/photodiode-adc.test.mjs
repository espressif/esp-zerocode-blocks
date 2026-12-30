// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// drivers/photodiode_adc: the published value rises with light on either
// wiring. A photoresistor on the ground side of its divider (the common LM393
// light module, M5's Unit Light) pulls the pin DOWN as it gets brighter, and
// scaling that raw count straight up publishes a lit room as a dark one.
// Darkness on such a board is the pin at the supply, and the count a chip gives
// there is not always raw_max: an ESP32-C6 at 12 dB reads 3.3 V near 3600.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const CXX = process.env.CXX || 'c++'
const haveCxx = spawnSync(CXX, ['--version']).status === 0
const BUS = join(ROOT, 'base_firmware/components/app_driver')
const SLOTS = join(ROOT, 'code_blocks/drivers/photodiode_adc/slots')

const TYPES = `#pragma once
#include <stdint.h>
#include <stdbool.h>
typedef enum { APP_DRIVER_PARAM_NONE = 0, APP_DRIVER_PARAM_LUX, APP_DRIVER_PARAM_MAX } app_driver_param_id_t;
typedef union { bool b; uint8_t u8; int16_t i16; uint16_t u16; uint32_t u32; } app_driver_param_val_t;
#define APP_DRIVER_MAX_SOLUTIONS 8
typedef uint8_t app_driver_handle_t;
#define APP_DRIVER_SOURCE_LOCAL 0
typedef void (*app_driver_notify_cb_t)(app_driver_param_id_t, app_driver_param_val_t, app_driver_handle_t, void *);
`
// The ADC: the raw count is whatever the test sets.
const STUBS = `
typedef void *adc_oneshot_unit_handle_t; typedef int adc_channel_t;
static int g_raw = 0;
static esp_err_t adc_oneshot_read(adc_oneshot_unit_handle_t, adc_channel_t, int *raw) { *raw = g_raw; return ESP_OK; }
adc_oneshot_unit_handle_t s_l_adc = (void *)1;
`
const DEFAULTS = { adc_unit: 0, adc_channel: 3, attenuation: 3, poll_interval_ms: 1000, raw_max: 4095, value_scale: 50000, falls_with_light: 0, supply_mv: 3300, value_param: 'APP_DRIVER_PARAM_LUX' }
const fill = (f, cfg) => eng.__substituteForTest(readFileSync(join(SLOTS, f), 'utf8'), { prefix: 'L', prefix_lc: 'l', cfg: { ...DEFAULTS, ...cfg } })

/** The value published for each raw count, space separated. */
function run(cfg, raws, top) {
  const prog = `#include "app_driver.h"
#include <cstdio>
esp_err_t app_driver_apply_param(app_driver_param_id_t, app_driver_param_val_t) { return ESP_OK; }
${STUBS}
${top === undefined ? '' : `int s_l_adc_top = ${top};`}
${fill('config_defines.h', cfg)}
${fill('logic_statics.c', cfg)}
int main() {
    const int raws[] = { ${raws.join(', ')} };
    for (int r : raws) {
        g_raw = r; l_adc_poll_cb(NULL);
        app_driver_param_val_t x = {}; app_driver_get_param(APP_DRIVER_PARAM_LUX, &x);
        printf("%d ", x.u16);
    }
    return 0;
}`
  const dir = mkdtempSync(join(tmpdir(), 'zc-photo-'))
  try {
    writeFileSync(join(dir, 'app_driver_types.h'), TYPES)
    writeFileSync(join(dir, 'a.cpp'), prog)
    execFileSync(CXX, ['-std=c++17', '-Wno-unused-function', '-pthread', '-DAPP_DRIVER_POLL_NO_TASK', '-I', dir, '-I', join(BUS, 'test/shims'), '-I', join(BUS, 'include'),
      '-o', join(dir, 'a.out'), join(dir, 'a.cpp'), join(BUS, 'app_driver_cb.cpp')], { stdio: 'pipe' })
    return execFileSync(join(dir, 'a.out'), { encoding: 'utf8' }).trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('photodiode_adc: a pin that rises with light is scaled straight up', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  assert.equal(run({}, [0, 819, 4095, 5000]), '0 10000 50000 50000')
})

test('photodiode_adc: falls_with_light turns the reading over', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  // The LM393 light module in a lit room: the cell pulls the pin to ~0.4 V
  // (raw ~500), which must publish as bright; in the dark the pin sits near
  // the rail and must publish as dark.
  const out = run({ falls_with_light: 1 }, [500, 3900, 4095, 0, 5000], 4095).split(' ').map(Number)
  assert.deepEqual(out, [43894, 2380, 0, 50000, 0])
  assert.ok(out[0] > out[1], 'the lit room reads brighter than the dark one')
})

test('photodiode_adc: darkness is the pin at the supply, wherever the chip counts it', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  // An ESP32-C6 at 12 dB: 3300 mV is 3613 counts. The LM393 module in the
  // dark puts 3267 mV on the pin (the cell's 1 MOhm under 10k), 3577 counts.
  // Counted down from 4095 that published 6324, an eighth of the way up, and
  // a night light waiting for "below 6000" never came on.
  const out = run({ falls_with_light: 1 }, [3577, 3613, 4095, 1807, 0], 3613).split(' ').map(Number)
  assert.deepEqual(out, [498, 0, 0, 24993, 50000])
})

/** The count found for the supply, for each calibration `mv(raw)` given as C. */
function topCounts(cfg, curves) {
  const prog = `#include <cstdio>
#include <cstddef>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_INVALID_ARG 0x102
#define SOC_ADC_PERIPH_NUM 1
typedef void *adc_oneshot_unit_handle_t; typedef int adc_unit_t; typedef void *adc_cali_handle_t;
typedef struct { adc_unit_t unit_id; } adc_oneshot_unit_init_cfg_t;
static esp_err_t adc_oneshot_new_unit(const adc_oneshot_unit_init_cfg_t *, adc_oneshot_unit_handle_t *out) { *out = (void *)1; return ESP_OK; }
static int g_curve = 0;
static esp_err_t adc_cali_raw_to_voltage(adc_cali_handle_t, int raw, int *mv) {
    switch (g_curve) {
${curves.map((c, i) => `    case ${i}: ${c}`).join('\n')}
    }
    return ESP_FAIL;
}
${fill('config_defines.h', cfg)}
${fill('driver_statics.c', cfg)}
int main() {
    for (g_curve = 0; g_curve < ${curves.length}; g_curve++) printf("%d ", l_adc_top_count((void *)1));
    return 0;
}`
  const dir = mkdtempSync(join(tmpdir(), 'zc-photo-top-'))
  try {
    writeFileSync(join(dir, 'a.cpp'), prog)
    execFileSync(CXX, ['-std=c++17', '-Wno-unused-function', '-o', join(dir, 'a.out'), join(dir, 'a.cpp')], { stdio: 'pipe' })
    return execFileSync(join(dir, 'a.out'), { encoding: 'utf8' }).trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('photodiode_adc: the supply\'s count comes from the chip\'s calibration', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  const out = topCounts({ falls_with_light: 1 }, [
    '*mv = raw * 1370 / 1500; return ESP_OK;',           // ESP32-C6 at 12 dB: 4095 reads 3740 mV
    '*mv = raw * 2900 / 4095; return ESP_OK;',           // a converter that tops out under the supply
    '*mv = 142 + raw * 3200 / 4095; return ESP_OK;',     // a line with an offset, 4095 reads 3342 mV
    'return ESP_FAIL;',                                  // no usable calibration
    'if (raw == 4095) { *mv = 3740; return ESP_OK; } return ESP_FAIL;',
  ])
  assert.equal(out, '3614 4095 4042 4095 4095')
  // A 5 V module on a divider, or a 3.0 V rail, moves the point with supply_mv.
  assert.equal(topCounts({ falls_with_light: 1, supply_mv: 3000 }, ['*mv = raw * 1370 / 1500; return ESP_OK;']), '3285')
})

test('photodiode_adc: only falls_with_light asks for a calibration', () => {
  for (const f of ['driver_statics.c', 'driver_init.c']) {
    assert.doesNotMatch(fill(f, {}), /adc_cali|adc_top|\{\{/, f)
    assert.match(fill(f, { falls_with_light: 1 }), /adc_cali_raw_to_voltage|l_adc_top_count/, f)
    assert.doesNotMatch(fill(f, { falls_with_light: 1 }), /\{\{/, f)
  }
  assert.match(fill('logic_statics.c', { falls_with_light: 1 }), /raw = raw > top \? 0 : top - raw;/)
})

test('photodiode_adc: the default renders the poll as it was before the option', () => {
  const src = fill('logic_statics.c', {})
  assert.doesNotMatch(src, /falls as the light rises|\{\{/)
  assert.match(src, /if \(raw > L_ADC_RAW_MAX\) raw = L_ADC_RAW_MAX;\n    uint32_t scaled/)
})
