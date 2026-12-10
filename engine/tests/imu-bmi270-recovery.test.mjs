// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// drivers/imu_bmi270 against a simulated BMI270 that, like the real part,
// produces no samples (all zero) until its configuration file is uploaded: one
// that answers only after boot is picked up, one that is power-cycled
// (forgetting its upload and its +/-2 g range) is configured again, and one
// that loses its configuration with the bus still up is configured again too.
// An all-zero read is never taken for movement.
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
const SLOTS = join(ROOT, 'code_blocks/drivers/imu_bmi270/slots')
const cfg = { i2c_port: 0, i2c_address: 0x68, i2c_freq_hz: 400000, poll_interval_ms: 100, motion_threshold_mg: 150, motion_hold_ms: 2000, motion_param: 'P_MOTION', orientation_param: '' }
const fill = (f) => eng.__substituteForTest(readFileSync(join(SLOTS, f), 'utf8'), { prefix: 'IMU', prefix_lc: 'imu', cfg })

const HARNESS = (defines, statics, init) => String.raw`
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_LOGE(tag, ...) ((void)(tag))
static int g_warns = 0;
#define ESP_LOGW(tag, ...) ((void)(tag), g_warns++)
#define ESP_LOGI(tag, ...) ((void)(tag))
static const char *TAG = "t";
static const char *esp_err_to_name(esp_err_t) { return "e"; }
static void vTaskDelay(int) {}
#define pdMS_TO_TICKS(x) (x)
static void esp_rom_delay_us(int) {}
static int64_t esp_timer_get_time(void) { static int64_t t = 0; return t += 100000; }
typedef void *i2c_master_bus_handle_t;
typedef void *i2c_master_dev_handle_t;
typedef int i2c_port_num_t;
struct i2c_device_config_t { int dev_addr_length; uint16_t device_address; uint32_t scl_speed_hz; };
enum { I2C_ADDR_BIT_LEN_7 };
static esp_err_t i2c_master_get_bus_handle(i2c_port_num_t, i2c_master_bus_handle_t *b) { *b = (void *)1; return ESP_OK; }
static esp_err_t i2c_master_bus_add_device(i2c_master_bus_handle_t, const i2c_device_config_t *, i2c_master_dev_handle_t *d) { *d = (void *)1; return ESP_OK; }
/* The simulated BMI270: registers survive only while powered. */
static bool g_powered = false;
static uint8_t g_reg[256];
static void reset_regs() { for (int i = 0; i < 256; i++) g_reg[i] = 0; g_reg[0x41] = 0x02; /* reset: +/-8 g */ }
static void power_cycle(bool on) { g_powered = on; reset_regs(); }
static bool g_range_stuck = false;
static size_t g_uploaded = 0;
static esp_err_t i2c_master_transmit(i2c_master_dev_handle_t, const uint8_t *b, size_t n, int)
{
    if (!g_powered) return ESP_FAIL;
    if (b[0] == 0x5E) { g_uploaded += n - 1; return ESP_OK; }
    if (n != 2) return ESP_OK;
    if (b[0] == 0x7E && b[1] == 0xB6) { reset_regs(); g_uploaded = 0; return ESP_OK; }
    if (b[0] == 0x59 && b[1] == 0x01) { g_reg[0x21] = g_uploaded >= 8192 ? 0x01 : 0x02; return ESP_OK; }
    if (!(g_range_stuck && b[0] == 0x41)) g_reg[b[0]] = b[1];
    return ESP_OK;
}
static esp_err_t i2c_master_transmit_receive(i2c_master_dev_handle_t, const uint8_t *w, size_t, uint8_t *r, size_t n, int)
{
    if (!g_powered) return ESP_FAIL;
    uint8_t reg = w[0];
    if (reg == 0x00) { r[0] = 0x24; return ESP_OK; }
    if (reg == 0x0C) { int16_t z = g_reg[0x21] == 0x01 ? 16384 : 0; uint8_t d[6] = { 0, 0, 0, 0, (uint8_t)(z & 0xFF), (uint8_t)(z >> 8) }; for (size_t i = 0; i < n; i++) r[i] = d[i]; return ESP_OK; }
    for (size_t i = 0; i < n; i++) r[i] = g_reg[reg + i];
    return ESP_OK;
}
union app_driver_param_val_t { bool b; uint8_t u8; uint16_t u16; };
enum { P_MOTION };
#define APP_DRIVER_SOURCE_LOCAL 0
static int g_moves = 0;
static int app_driver_set_param(int, app_driver_param_val_t v, int) { if (v.b) g_moves++; return 0; }
/* Bosch's Sensor API, as far as this block uses it: soft reset, then the
   upload in read_write_len chunks, then the status. */
#define BMI2_INTF_RETURN_TYPE int8_t
#define BMI2_INTF_RET_SUCCESS 0
#define BMI2_E_COM_FAIL -2
#define BMI2_OK 0
#define BMI2_I2C_INTF 1
struct bmi2_dev {
    int intf;
    BMI2_INTF_RETURN_TYPE (*read)(uint8_t, uint8_t *, uint32_t, void *);
    BMI2_INTF_RETURN_TYPE (*write)(uint8_t, const uint8_t *, uint32_t, void *);
    void (*delay_us)(uint32_t, void *);
    uint16_t read_write_len;
    uint8_t load_status;
};
static int8_t bmi270_init(bmi2_dev *d)
{
    static uint8_t blob[8192];
    uint8_t v = 0xB6;
    if (d->write(0x7E, &v, 1, nullptr) != 0) return BMI2_E_COM_FAIL;
    v = 0x00; d->write(0x59, &v, 1, nullptr);
    for (size_t at = 0; at < sizeof(blob); at += d->read_write_len)
        if (d->write(0x5E, &blob[at], d->read_write_len, nullptr) != 0) return BMI2_E_COM_FAIL;
    v = 0x01; d->write(0x59, &v, 1, nullptr);
    d->delay_us(20000, nullptr);
    if (d->read(0x21, &d->load_status, 1, nullptr) != 0) return BMI2_E_COM_FAIL;
    return d->load_status == 0x01 ? BMI2_OK : -9;
}
typedef void (*app_driver_poll_fn_t)(void *);
static app_driver_poll_fn_t g_cb;
static esp_err_t app_driver_poll_every(app_driver_poll_fn_t fn, void *, uint32_t) { g_cb = fn; return ESP_OK; }
${defines}
${statics}
static std::string out;
static void polls(int n) { for (int i = 0; i < n; i++) g_cb(nullptr); out += std::to_string(s_imu_present) + (g_reg[0x41] == 0x00 ? "c" : "-") + " "; }
int main()
{
    power_cycle(false);
    ${init}
    polls(3);                        /* absent at boot */
    power_cycle(true); polls(1);     /* appears: probed and configured */
    polls(2);                        /* steady */
    power_cycle(false); polls(3);    /* gone: back to probing */
    power_cycle(true); polls(1);     /* back, unconfigured: configured again */
    /* A part whose range write never lands: retried every poll, warned once. */
    g_warns = 0; g_range_stuck = true; power_cycle(false); polls(3); power_cycle(true); polls(5);
    out += "w" + std::to_string(g_warns) + " ";
    g_range_stuck = false; polls(1);  /* the range write lands again */
    /* Configuration lost with the bus still up: zero reads, then configured again. */
    g_reg[0x21] = 0x00; polls(2); polls(1); polls(1);
    out += "m" + std::to_string(g_moves);
    printf("%s\n", out.c_str());
    return 0;
}
`

test('imu_bmi270: absent at boot is picked up later; a power-cycled part is configured again', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'zc-imu-'))
  try {
    writeFileSync(join(dir, 'main.cpp'), HARNESS(fill('config_defines.h'), fill('driver_statics.c'), fill('driver_init.c')))
    execFileSync(CXX, ['-std=c++20', '-Wno-unused-function', '-o', join(dir, 'a.out'), join(dir, 'main.cpp')], { stdio: 'pipe' })
    assert.equal(execFileSync(join(dir, 'a.out'), { encoding: 'utf8' }).trim(), '0- 1c 1c 0- 1c 0- 0- w3 1c 1c 0c 1c m0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
