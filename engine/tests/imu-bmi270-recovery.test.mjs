// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// drivers/imu_bmi270 against a simulated BMI270 that, like the real part,
// produces no samples (all zero) until its configuration file is uploaded: one
// that answers only after boot is picked up, one that is power-cycled
// (forgetting its upload and its +/-2 g range) is configured again, and one
// that loses its configuration with the bus still up is configured again too.
// An all-zero read is never taken for movement. A part the board manager
// already configured is not uploaded to again, one it later resets is, and a
// knock fires one event per impact.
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
const base = { i2c_port: 0, i2c_address: 0x68, i2c_freq_hz: 400000, poll_interval_ms: 100, motion_threshold_mg: 150, motion_hold_ms: 2000, knock_threshold_mg: 650, knock_poll_ms: 10, board_device: '', motion_param: 'P_MOTION', knock_param: '', orientation_param: '' }
const fill = (f, cfg) => eng.__substituteForTest(readFileSync(join(SLOTS, f), 'utf8'), { prefix: 'IMU', prefix_lc: 'imu', cfg })

const HARNESS = (defines, statics, init, body, board) => String.raw`
#include <cmath>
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
/* The clock moves 100 ms per poll, as at the block's default period. */
static int64_t g_now_us = 0;
static int64_t esp_timer_get_time(void) { return g_now_us; }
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
/* A part that answers its CHIP_ID but never reports init-ok after an upload. */
static bool g_init_broken = false;
static size_t g_uploaded = 0;
static int g_uploads = 0;
/* Total acceleration the simulated part feels, along z, in mg. */
static int g_z_mg = 1000;
static esp_err_t i2c_master_transmit(i2c_master_dev_handle_t, const uint8_t *b, size_t n, int)
{
    if (!g_powered) return ESP_FAIL;
    if (b[0] == 0x5E) { g_uploaded += n - 1; return ESP_OK; }
    if (n != 2) return ESP_OK;
    if (b[0] == 0x7E && b[1] == 0xB6) { reset_regs(); g_uploaded = 0; g_uploads++; return ESP_OK; }
    if (b[0] == 0x59 && b[1] == 0x01) { g_reg[0x21] = g_uploaded >= 8192 && !g_init_broken ? 0x01 : 0x02; return ESP_OK; }
    if (!(g_range_stuck && b[0] == 0x41)) g_reg[b[0]] = b[1];
    return ESP_OK;
}
static esp_err_t i2c_master_transmit_receive(i2c_master_dev_handle_t, const uint8_t *w, size_t, uint8_t *r, size_t n, int)
{
    if (!g_powered) return ESP_FAIL;
    uint8_t reg = w[0];
    if (reg == 0x00) { r[0] = 0x24; return ESP_OK; }
    if (reg == 0x0C) { bool on = g_reg[0x21] == 0x01 && (g_reg[0x7D] & 0x04); int32_t raw = (int32_t)g_z_mg * 16384 / 1000; int16_t z = on ? (int16_t)(raw > 32767 ? 32767 : raw) : 0; uint8_t d[6] = { 0, 0, 0, 0, (uint8_t)(z & 0xFF), (uint8_t)(z >> 8) }; for (size_t i = 0; i < n; i++) r[i] = d[i]; return ESP_OK; }
    for (size_t i = 0; i < n; i++) r[i] = g_reg[reg + i];
    return ESP_OK;
}
union app_driver_param_val_t { bool b; uint8_t u8; uint16_t u16; };
enum { P_MOTION, P_KNOCK };
#define APP_DRIVER_SOURCE_LOCAL 0
static int g_moves = 0;
static int app_driver_set_param(int, app_driver_param_val_t v, int) { if (v.b) g_moves++; return 0; }
static std::string g_knocks;
static int app_driver_fire_event(int, app_driver_param_val_t v, int) { g_knocks += "k" + std::to_string(v.u16) + " "; return 0; }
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
static void polls(int n) { for (int i = 0; i < n; i++) { g_now_us += 100000; g_cb(nullptr); } out += std::to_string(s_imu_present) + (g_reg[0x41] == 0x00 ? "c" : "-") + " "; }
${board}
int main()
{
    power_cycle(false);
    ${init}
${body}
    printf("%s\n", out.c_str());
    return 0;
}
`

function run(cfg, body, board = '') {
  const dir = mkdtempSync(join(tmpdir(), 'zc-imu-'))
  try {
    writeFileSync(join(dir, 'main.cpp'), HARNESS(fill('config_defines.h', cfg), fill('driver_statics.c', cfg), fill('driver_init.c', cfg), body, board))
    /* An undefined weak function is null on ELF; Mach-O's linker must be told.
     * -Wno-address: the board cases define the function in this file, and GCC
     * (not clang) then calls the block's null test an error under -Werror. */
    const weak = process.platform === 'darwin' ? ['-Wl,-U,_esp_board_manager_init_device_by_name'] : []
    execFileSync(CXX, ['-std=c++20', '-Wall', '-Werror', '-Wno-unused-function', '-Wno-unused-but-set-variable', '-Wno-address', ...weak, '-o', join(dir, 'a.out'), join(dir, 'main.cpp')], { stdio: 'pipe' })
    return execFileSync(join(dir, 'a.out'), { encoding: 'utf8' }).trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const RECOVERY = String.raw`    polls(3);                        /* absent at boot */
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
`

test('imu_bmi270: absent at boot is picked up later; a power-cycled part is configured again', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  assert.equal(run(base, RECOVERY), '0- 1c 1c 0- 1c 0- 0- w3 1c 1c 0c 1c m0')
})

/* The board manager's device init, as the ESP-Mosaico's imu_sensor does it:
   the part powered and configured, or an error. */
const boardManager = (result) => String.raw`
static int g_bd_calls = 0;
extern "C" esp_err_t esp_board_manager_init_device_by_name(const char *name)
{
    g_bd_calls++;
    if (strcmp(name, "imu_sensor") != 0 || ${result} != ESP_OK) return ${result};
    g_powered = true; reset_regs(); g_reg[0x21] = 0x01;
    return ESP_OK;
}`
const boardCfg = { ...base, board_device: 'imu_sensor' }

test('imu_bmi270: a part the board configured is not uploaded to; a later reset of it is recovered', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  const body = String.raw`
    polls(2);
    out += "b" + std::to_string(g_bd_calls) + " u" + std::to_string(g_uploads) + " ";
    g_reg[0x7D] = 0x00;                      /* accelerometer switched off, configuration kept */
    polls(3); polls(1);
    out += "u" + std::to_string(g_uploads) + " ";
    g_reg[0x21] = 0x00; g_reg[0x7D] = 0x00;  /* reset by the board: configuration gone */
    polls(3); polls(1);
    out += "u" + std::to_string(g_uploads) + " m" + std::to_string(g_moves);
`
  /* An initialised part is never soft-reset from here (u0 after the first
     recovery): only its registers are written again. */
  assert.equal(run(boardCfg, body, boardManager('ESP_OK')), '1c b1 u0 0c 1c u0 0c 1c u1 m0')
})

test('imu_bmi270: board_device falls back to its own upload when the board fails or is absent', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  const body = String.raw`
    power_cycle(true); polls(2);
    out += "u" + std::to_string(g_uploads) + " w" + std::to_string(g_warns);
`
  assert.equal(run(boardCfg, body, boardManager('ESP_FAIL')), '1c u1 w1')
  assert.equal(run(boardCfg, body), '1c u1 w1')
})

test('imu_bmi270: one knock event per impact, none at boot or from all-zero reads', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  const body = String.raw`
    power_cycle(true);
    g_z_mg = 0; polls(1);                    /* unconfigured reads would be 1000 mg away */
    g_z_mg = 1000; polls(3);                 /* calm: arms */
    g_z_mg = 2400; polls(1);                 /* a knock (the +/-2 g range saturates near 2000 mg) */
    g_z_mg = 1900; polls(3);                 /* still ringing: no second event */
    g_z_mg = 1000; polls(4);                 /* settles, re-arms */
    g_z_mg = 300; polls(1);                  /* a second knock, the other way */
    g_z_mg = 1000; polls(4);
    g_reg[0x21] = 0x00; polls(3);            /* configuration lost: zeros, no knock */
    out += g_knocks + "m" + std::to_string(g_moves);
`
  assert.equal(run({ ...base, motion_param: '', knock_param: 'P_KNOCK' }, body), '1c 1c 1c 1c 1c 1c 1c 0c k999 k701 m0')
})

test('imu_bmi270: a part that never finishes initialising is uploaded to less and less often, then picked up', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  const body = String.raw`
    power_cycle(true); g_init_broken = true;
    polls(40);                               /* 4 s */
    out += "u" + std::to_string(g_uploads) + " ";
    polls(80);                               /* 8 s more, at the 4 s ceiling */
    out += "u" + std::to_string(g_uploads) + " ";
    g_init_broken = false; polls(41);        /* the fault clears: picked up within one pause */
    out += "u" + std::to_string(g_uploads) + " ";
    /* Backoff starts over after a success: a later failure is retried at 250 ms. */
    g_init_broken = true; power_cycle(false); power_cycle(true); polls(3); polls(4);
    out += "u" + std::to_string(g_uploads);
`
  assert.equal(run(base, body), '0- u5 0- u7 1c u8 0- 0- u10')
})

test('imu_bmi270: a configured part that really reads 0 g is not reset', { skip: !haveCxx && 'no host C++ compiler' }, () => {
  const body = String.raw`
    power_cycle(true); polls(2);
    g_z_mg = 0; polls(30);                   /* a simulated part set to x = y = z = 0 */
    out += "u" + std::to_string(g_uploads) + " w" + std::to_string(g_warns) + " ";
    g_z_mg = 1000; polls(2);
    out += "m" + std::to_string(g_moves);
`
  assert.equal(run({ ...base, knock_param: 'P_KNOCK' }, body), '1c 0c u1 w1 1c m0')
})
