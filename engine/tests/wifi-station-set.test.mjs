// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// behaviors/wifi_station's wifi-set against a simulated Wi-Fi driver that, like
// the real one, refuses a new configuration while it is still joining a
// network: a network set during a join is the one the driver then joins, a
// refusal the driver still makes is reported instead of "connecting", and an
// empty name clears the network without an error or a join.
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
const SLOTS = join(ROOT, 'code_blocks/behaviors/wifi_station/slots')
const fill = (f) => eng.__substituteForTest(readFileSync(join(SLOTS, f), 'utf8'), { prefix: 'WIFI', prefix_lc: 'wifi', cfg: { max_backoff_s: 300 } })

const HARNESS = (defines, statics, body) => String.raw`
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#define CONFIG_SOC_WIFI_SUPPORTED 1
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_ERR_INVALID_SIZE 0x104
#define ESP_ERR_WIFI_SSID 0x300a
#define ESP_ERR_WIFI_STATE 0x3006
#define ESP_LOGW(tag, ...) ((void)(tag))
#define ESP_LOGI(tag, ...) ((void)(tag))
static const char *TAG = "t";
static const char *esp_err_to_name(esp_err_t e) { return e == ESP_ERR_WIFI_STATE ? "ESP_ERR_WIFI_STATE" : e == ESP_ERR_WIFI_SSID ? "ESP_ERR_WIFI_SSID" : "e"; }
static size_t t_strlcpy(char *d, const char *s, size_t n) { snprintf(d, n, "%s", s); return strlen(s); }
#define strlcpy t_strlcpy
/* What the console shows. */
static std::string g_said;
static int t_printf(const char *fmt, ...) { char b[256]; va_list ap; va_start(ap, fmt); vsnprintf(b, sizeof(b), fmt, ap); va_end(ap); g_said += b; return 0; }
#define printf t_printf
/* Storage always works. */
typedef int nvs_handle_t;
enum { NVS_READWRITE };
static esp_err_t nvs_open(const char *, int, nvs_handle_t *) { return ESP_OK; }
static esp_err_t nvs_set_str(nvs_handle_t, const char *, const char *) { return ESP_OK; }
static esp_err_t nvs_commit(nvs_handle_t) { return ESP_OK; }
static void nvs_close(nvs_handle_t) {}
typedef void *esp_timer_handle_t;
static esp_err_t esp_timer_stop(esp_timer_handle_t) { return ESP_OK; }
static esp_err_t esp_timer_start_once(esp_timer_handle_t, uint64_t) { return ESP_OK; }
/* The simulated driver: its own copy of the network, and whether it is joining. */
struct wifi_sta_config_t { uint8_t ssid[32]; uint8_t password[64]; };
union wifi_config_t { wifi_sta_config_t sta; };
enum { WIFI_IF_STA };
static bool g_joining = false, g_always_refuse = false;
static int g_connects = 0;
static std::string g_driver_ssid;
static esp_err_t esp_wifi_set_config(int, wifi_config_t *c)
{
    if (g_joining || g_always_refuse) return ESP_ERR_WIFI_STATE;   /* "sta is connecting, cannot set config" */
    g_driver_ssid = (const char *)c->sta.ssid;
    return ESP_OK;
}
static esp_err_t esp_wifi_disconnect(void) { g_joining = false; return ESP_OK; }
static esp_err_t esp_wifi_connect(void)
{
    if (g_driver_ssid.empty()) return ESP_ERR_WIFI_SSID;
    g_connects++; g_joining = true;
    return ESP_OK;
}
/* Only named by the event handler and the other two commands. */
typedef const char *esp_event_base_t;
static esp_event_base_t WIFI_EVENT = "w", IP_EVENT = "i";
enum { WIFI_EVENT_STA_DISCONNECTED, IP_EVENT_STA_GOT_IP };
struct wifi_event_sta_disconnected_t { uint8_t reason; };
struct esp_ip4_addr_t { uint32_t addr; };
struct esp_netif_ip_info_t { esp_ip4_addr_t ip; };
struct ip_event_got_ip_t { esp_netif_ip_info_t ip_info; };
#define IPSTR "%d"
#define IP2STR(a) (int)(a)->addr
struct esp_netif_t;
static esp_netif_t *esp_netif_get_handle_from_ifkey(const char *) { return nullptr; }
static esp_err_t esp_netif_get_ip_info(esp_netif_t *, esp_netif_ip_info_t *) { return ESP_OK; }
struct wifi_ap_record_t { int8_t rssi; };
static esp_err_t esp_wifi_sta_get_ap_info(wifi_ap_record_t *) { return -1; }
static esp_err_t app_console_read_line(const char *, char *, size_t, bool, int) { return -1; }
${defines}
${statics}
static int set(const char *ssid, const char *pass)
{
    char a0[] = "wifi-set", a1[33], a2[65];
    snprintf(a1, sizeof(a1), "%s", ssid); snprintf(a2, sizeof(a2), "%s", pass);
    char *argv[] = { a0, a1, a2 };
    g_said.clear();
    return wifi_set_cmd(pass[0] ? 3 : 2, argv);
}
int main()
{
    s_wifi_owned = true;
    std::string out;
${body}
    fputs(out.c_str(), stdout);
    return 0;
}
`

function run(body) {
  const dir = mkdtempSync(join(tmpdir(), 'zc-wifi-'))
  try {
    writeFileSync(join(dir, 'main.cpp'), HARNESS(fill('config_defines.h'), fill('logic_statics.c'), body))
    execFileSync(CXX, ['-std=c++20', '-Wall', '-Werror', '-Wno-unused-function', '-Wno-unused-variable', '-o', join(dir, 'a.out'), join(dir, 'main.cpp')], { stdio: ['ignore', 'pipe', 'inherit'] })
    return execFileSync(join(dir, 'a.out'), { encoding: 'utf8' }).trim().split('\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const skip = !haveCxx && 'no host C++ compiler'
const REPORT = String.raw`    out += std::to_string(rc) + "|" + g_driver_ssid + "|" + std::to_string(g_connects) + "|" + g_said;`

test('wifi_station: a network set while the old one is still being joined is the one the driver joins', { skip }, () => {
  const [line] = run(String.raw`    set("oldnet", "oldpass12");               /* joining oldnet from here on */
    int rc = set("newnet", "newpass12");
${REPORT}`)
  assert.equal(line, "0|newnet|2|saved - connecting to 'newnet'")
})

test('wifi_station: a refusal by the driver is reported, not printed as connecting', { skip }, () => {
  const [line] = run(String.raw`    set("oldnet", "oldpass12");
    g_always_refuse = true;
    int rc = set("newnet", "newpass12");
${REPORT}`)
  assert.equal(line, '1|oldnet|1|saved, but could not connect now: ESP_ERR_WIFI_STATE - restart the device to use it')
})

test('wifi_station: an empty name clears the network without an error and without a join', { skip }, () => {
  const [line] = run(String.raw`    set("oldnet", "oldpass12");
    int rc = set("", "");
${REPORT}`)
  assert.equal(line, '0||1|saved - no network is set now; the device stays offline until wifi-setup gives it one')
})
