// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// drivers/aht10 and drivers/aht21 against a simulated sensor that forgets its
// setup when it loses power: unplugged and plugged back in, cut off between two
// polls, missing at boot, or never calibrating at all. The block sets it up
// again by itself, and never publishes a frame from a sensor that is not
// calibrated.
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
const cfg = { i2c_freq_hz: 100000, i2c_port: 0, i2c_address: 0x38, poll_interval_ms: 5000, temp_param: 'P_T', humidity_param: 'P_H', status_param: 'P_OK' }

const HARNESS = (setupCmd, defines, statics, init) => String.raw`
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_INVALID_CRC 0x109
#define ESP_ERR_NOT_FINISHED 0x10C
#define ESP_ERR_NOT_ALLOWED 0x10D
static int g_warns = 0;
#define ESP_LOGE(tag, ...) ((void)(tag))
#define ESP_LOGW(tag, ...) ((void)(tag), g_warns++)
#define ESP_LOGI(tag, ...) ((void)(tag))
static const char *TAG = "t";
static const char *esp_err_to_name(esp_err_t) { return "e"; }
/* A 100 Hz tick at its shortest: a delay of n ticks may end just after n - 1. */
static int g_ms = 0;
#define pdMS_TO_TICKS(ms) ((ms) / 10)
static void vTaskDelay(int ticks) { if (ticks > 1) g_ms += (ticks - 1) * 10; }
typedef void *i2c_master_bus_handle_t;
typedef void *i2c_master_dev_handle_t;
typedef int i2c_port_num_t;
struct i2c_device_config_t { int dev_addr_length; uint16_t device_address; uint32_t scl_speed_hz; };
enum { I2C_ADDR_BIT_LEN_7 };
static esp_err_t i2c_master_get_bus_handle(i2c_port_num_t, i2c_master_bus_handle_t *b) { *b = (void *)1; return ESP_OK; }
static esp_err_t i2c_master_bus_add_device(i2c_master_bus_handle_t, const i2c_device_config_t *, i2c_master_dev_handle_t *d) { *d = (void *)1; return ESP_OK; }
/* The simulated sensor: 25 degC and 50 %RH once it is set up; before that a
   frame of zeros (-50 degC, 0 %RH) with a correct CRC and the calibration bit
   clear. */
static bool g_there = false, g_calibrated = false, g_never = false;
static uint32_t g_h = 0x80000, g_t = 0x60000;
static int g_busy_until = 0, g_setups = 0, g_rushed = 0;
static void power(bool on) { g_there = on; g_calibrated = false; g_busy_until = 0; }
static esp_err_t i2c_master_transmit(i2c_master_dev_handle_t, const uint8_t *b, size_t, int)
{
    if (!g_there) return ESP_FAIL;
    if (g_ms < g_busy_until) g_rushed++;
    if (b[0] == ${setupCmd}) { g_setups++; g_calibrated = !g_never; g_busy_until = g_ms + 35; return ESP_OK; }
    if (b[0] == 0xAC) { g_busy_until = g_ms + 75; return ESP_OK; }
    return ESP_FAIL;
}
static esp_err_t i2c_master_receive(i2c_master_dev_handle_t, uint8_t *b, size_t n, int)
{
    if (!g_there) return ESP_FAIL;
    uint32_t h = g_calibrated ? g_h : 0, t = g_calibrated ? g_t : 0;
    uint8_t f[7] = { (uint8_t)((g_ms < g_busy_until ? 0x80 : 0) | (g_calibrated ? 0x08 : 0)),
                     (uint8_t)(h >> 12), (uint8_t)(h >> 4), (uint8_t)((h << 4) | (t >> 16)), (uint8_t)(t >> 8), (uint8_t)t, 0xFF };
    for (int i = 0; i < 6; i++) { f[6] ^= f[i]; for (int k = 0; k < 8; k++) f[6] = (f[6] & 0x80) ? (uint8_t)((f[6] << 1) ^ 0x31) : (uint8_t)(f[6] << 1); }
    for (size_t i = 0; i < n; i++) b[i] = f[i];
    return ESP_OK;
}
/* What the product sees: "2500/5000" for a reading, "-" for a failed poll. */
union app_driver_param_val_t { bool b; uint8_t u8; int16_t i16; uint16_t u16; uint32_t u32; };
enum { P_T, P_H, P_OK };
#define APP_DRIVER_SOURCE_LOCAL 0
static std::string out;
static int app_driver_set_param(int id, app_driver_param_val_t v, int)
{
    if (id == P_T) out += std::to_string(v.i16) + "/";
    if (id == P_H) out += std::to_string(v.i16) + " ";
    if (id == P_OK && !v.b) out += "- ";
    return 0;
}
/* The poll task: the test runs the registered poll by hand. */
typedef void (*app_driver_poll_fn_t)(void *);
static app_driver_poll_fn_t g_cb;
static esp_err_t app_driver_poll_every(app_driver_poll_fn_t fn, void *, uint32_t) { g_cb = fn; return ESP_OK; }
${defines}
${statics}
static void boot() {
${init}
}
static void polls(int n) { for (int i = 0; i < n; i++) { g_cb(nullptr); g_ms += 5000; } }
int main(int, char **argv)
{
    std::string run = argv[1];
    if (run == "power") {
        power(true); boot(); polls(2);
        out += "| "; power(false); polls(2); power(true); polls(2);     /* unplugged, plugged back in */
        out += "| "; power(false); power(true); polls(3);               /* cut off between two polls */
        out += "| setups " + std::to_string(g_setups) + ", rushed " + std::to_string(g_rushed);
    } else if (run == "absent") {
        boot(); polls(2); power(true); polls(2);
    } else if (run == "never") {
        g_never = true; power(true); boot(); polls(24);                 /* two minutes */
        out += "| warnings " + std::to_string(g_warns);
    } else if (run == "scale") {                                        /* every value the sensor can send */
        power(true); g_calibrated = true;
        int wrong = 0;
        for (uint32_t raw = 0; raw < (1u << 20); raw++) {
            int16_t t = 0, h = 0;
            g_h = g_t = raw;
            aht_aht_fetch(&t, &h);
            /* The datasheet: RH = raw / 2^20 * 100, T = raw / 2^20 * 200 - 50. */
            if (h != floor(raw / 1048576.0 * 10000 + 0.5) || t != floor(raw / 1048576.0 * 20000 + 0.5) - 5000) wrong++;
        }
        out = std::to_string(wrong) + " wrong";
    }
    printf("%s\n", out.c_str());
    return 0;
}
`

/* Builds one block's slots into the harness and hands back a way to run it. */
function build(t, block, setupCmd) {
  const dir = mkdtempSync(join(tmpdir(), 'zc-aht-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fill = (f) => eng.__substituteForTest(readFileSync(join(ROOT, 'code_blocks/drivers', block, 'slots', f), 'utf8'), { prefix: 'AHT', prefix_lc: 'aht', cfg })
  writeFileSync(join(dir, 'main.cpp'), HARNESS(setupCmd, fill('config_defines.h'), fill('logic_statics.c'), fill('logic_init.c')))
  execFileSync(CXX, ['-std=c++20', '-Wno-unused-function', '-o', join(dir, 'a.out'), join(dir, 'main.cpp')], { stdio: 'pipe' })
  return (what) => execFileSync(join(dir, 'a.out'), [what], { encoding: 'utf8' }).trim()
}

for (const [block, setupCmd] of [['aht10', '0xE1'], ['aht21', '0xBE']]) {
  test(`${block}: a sensor that lost its setup is set up again, and nothing it says before that is published`, { skip: !haveCxx && 'no host C++ compiler' }, (t) => {
    const run = build(t, block, setupCmd)
    const ok = '2500/5000'
    assert.equal(run('power'), `${ok} ${ok} | - - ${ok} ${ok} | - ${ok} ${ok} | setups 3, rushed 0`)
    assert.equal(run('absent'), `- - ${ok} ${ok}`)
    // Never calibrated: no reading at all, said at once and then once a minute.
    assert.equal(run('never'), `${'- '.repeat(24)}| warnings 3`)
  })

  test(`${block}: every value the sensor can send reads as the datasheet's formula gives it, to the nearest 0.01`, { skip: !haveCxx && 'no host C++ compiler' }, (t) => {
    assert.equal(build(t, block, setupCmd)('scale'), '0 wrong')
  })
}
