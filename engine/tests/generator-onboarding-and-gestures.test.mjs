// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Onboarding the product can build on, and the board's own button + LED with
 * the surface a product actually needs. Generated over the REAL catalog, so a
 * block edit that loses any of it fails here.
 *
 * What each test is really guarding (2026-10, from six local runs of one AWS
 * IoT light, every one of which hand-wrote all three):
 *
 *   - console onboarding is a COMMAND THE FRAMEWORK SHIPS (aws-setup /
 *     mqtt-setup) over PUBLIC SETTERS, and the storage exists once. Before,
 *     the setters were static, so "the device asks for its credentials" cost a
 *     430-500 line wizard that copied the NVS layout or edited the framework.
 *     aws_iot's identity is device data, so its console onboarding is Wi-Fi;
 *   - the shared-network mqtt variant (Matter/RainMaker owns Wi-Fi) keeps
 *     refusing Wi-Fi — its setter says NOT_SUPPORTED and no mqtt-wifi exists;
 *   - drivers/board_button carries gestures (double click, long press, a hold
 *     to factory reset) on the BOARD's handle, and an unchanged product (a
 *     single-click toggle) generates no gesture timing it did not ask for;
 *   - drivers/board_led_strip renders colour only when a hue param is bound,
 *     and stays the on/off fixed-colour indicator otherwise.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))

/** The real catalog, assembled the way the publish step does; plus a board
 *  pack carrying a devkit's two on-board devices. */
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'zc-onb-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tpl = join(root, 'templates')
  execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'),
    '--out', join(tpl, 'code_blocks'), '--products-out', join(tpl, 'product_configurations')], { stdio: 'ignore' })
  const boards = join(root, 'boards')
  const board = join(boards, 'pack', 'demo_c3_devkit')
  mkdirSync(board, { recursive: true })
  writeFileSync(join(board, 'board_info.yaml'), 'board: demo_c3_devkit\nchip: esp32c3\n')
  writeFileSync(join(board, 'sdkconfig.defaults.board'), 'CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\n')
  writeFileSync(join(board, 'board_devices.yaml'),
    'devices:\n  - name: led_strip\n    type: led_strip\n  - name: boot_button\n    type: button\n')
  const paths = { templatesDir: tpl, baseFirmwareDir: join(ROOT, 'base_firmware'), boardsDir: boards }
  let n = 0
  const gen = async (product, { board: withBoard = false } = {}) => {
    const outDir = join(root, `out-${n++}`)
    await eng.generate(paths, {
      product,
      board: withBoard ? { schema: 'zc-board/1', selected: 'demo', chip: 'esp32c3',
                           bmgr: { board: 'demo_c3_devkit', resolved_from: 'exact' } } : null,
      outDir, chip: 'esp32c3',
    })
    return (rel) => readFileSync(join(outDir, rel), 'utf8')
  }
  const catalog = async (id) => {
    const all = await eng.listAllProducts(paths)
    const entry = all.find((p) => p.product.id === id || p.id === id)
    assert.ok(entry, `${id} is in the catalog`)
    return entry.product
  }
  return { gen, catalog }
}

/** Code only: the slots explain in comments what they deliberately do NOT
 *  call, and a test must not read that as a call. */
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

const demo = (instances, frameworks = []) => ({ id: 'demo', name: 'demo', description: 'demo', frameworks, instances })

/* ── console onboarding ──────────────────────────────────────────────── */

test('aws_iot ships a guided Wi-Fi aws-setup over a public setter, and its identity has no setter or command', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-conn-demo'))
  const header = read('components/app_aws_iot/include/app_aws_iot.h')
  for (const fn of ['app_aws_iot_set_wifi', 'app_aws_iot_configured', 'app_aws_iot_owns_wifi']) {
    assert.match(header, new RegExp(`\\b${fn}\\(`), `app_aws_iot.h declares ${fn}`)
  }
  // The identity is the flashed device data: nothing on the device rewrites it.
  for (const fn of ['app_aws_iot_set_endpoint', 'app_aws_iot_set_thing', 'app_aws_iot_set_cert',
                    'app_aws_iot_set_key', 'app_aws_iot_set_root_ca', 'app_aws_iot_clear_credentials']) {
    assert.ok(!header.includes(fn), `app_aws_iot.h has no ${fn}`)
  }
  const console = read('components/app_aws_iot/zc_aws_console.cpp')
  const registered = [...code(console).matchAll(/\{ "(aws-[a-z-]+)",/g)].map((m) => m[1])
  assert.deepEqual(registered, ['aws-setup', 'aws-wifi', 'aws-status', 'aws-inject'])
  // aws-inject is the bench's broker: it hands a (topic, payload) to the same
  // dispatcher a PUBLISH from AWS reaches, so a command handler can be driven on
  // the emulator with no session (2026-10-16: every command feature of an
  // aws_iot product was shipping "unverified").
  const inject = code(console).slice(code(console).indexOf('static void aws_inject_task'), code(console).indexOf('static void wifi_saved_note'))
  assert.match(inject, /static int aws_inject_cmd\(int argc, char \*\*argv\)/)
  assert.match(inject, /zc_aws_subs_dispatch\(&job->pub\)/)
  assert.ok(!/MQTTAgent_|app_aws_iot_publish\(/.test(inject), 'inject never touches the session')
  // Callbacks run on the session task's stack in real delivery; the console's
  // is half that, so inject delivers on a task of the same size.
  assert.match(inject, /xTaskCreate\(aws_inject_task, "aws_inject", ZC_AWS_TASK_STACK,/)
  assert.match(read('components/app_aws_iot/zc_aws_agent.cpp'), /xTaskCreate\(session_task, "aws_iot", ZC_AWS_TASK_STACK,/)
  // A topic nothing subscribes to says so, instead of silently doing nothing.
  assert.match(inject, /no subscription matches/)
  // ESP-IDF's console keeps quotes it does not open an argument with, so the
  // usage it is taught must be "no quotes", never "quote the JSON".
  const fw = parseYaml(readFileSync(join(ROOT, 'code_blocks/frameworks/aws_iot/block.yml'), 'utf8'))
  const injectLine = fw.onboarding.console.commands.find((c) => c.startsWith('aws-inject'))
  assert.match(injectLine, /no quotes/)
  assert.ok(!/quote a JSON|quote JSON/i.test(console + injectLine), 'never told to quote the payload')
  assert.match(console, /app_console_read_line\(/, 'it reads answers through the shared reader')
  // ONE implementation of the storage: the commands are wrappers.
  assert.ok(!/nvs_(open|set_|erase)/.test(console), 'no NVS access left in the console commands')
  assert.ok(!/fcntl|read\(STDIN_FILENO/.test(console), 'no private stdin reader left in the framework')
  assert.match(read('components/app_aws_iot/CMakeLists.txt'), /"zc_aws_config\.cpp"/)
  // The last will: a {thing} template substituted at EACH connect and passed
  // to MQTT_Connect; plus the
  // retained publish its "online" counterpart needs (before it existed, a
  // product hand-added a will to this component).
  assert.match(header, /esp_err_t app_aws_iot_set_will\(const char \*topic, const char \*payload, uint8_t qos, bool retain\);/)
  assert.match(header, /esp_err_t app_aws_iot_publish_retained\(/)
  const agent = read('components/app_aws_iot/zc_aws_agent.cpp')
  assert.match(agent, /zc_aws_will_for_connect\(&will, c->thing, will_topic, sizeof\(will_topic\),\s*will_payload, sizeof\(will_payload\)\) \? &will : NULL;\s*\n\s*bool session_present = false;\s*\n\s*st = MQTT_Connect\(&s_agent\.mqttContext, &ci, p_will,/)
  assert.match(read('components/app_aws_iot/zc_aws_config.cpp'), /strncmp\(p, "\{thing\}", 7\) == 0\) \{ ins = thing;/)
  // the heartbeat uses it when presence is on: will set at init, retained "online" on connect
  const withPresence = await gen(demo([
    { block: 'behaviors/aws_iot_heartbeat', prefix: 'HEARTBEAT', cfg: { topic_prefix: 'zerocode', period_s: 30, presence: 1 } },
  ], ['aws_iot']))
  const logic = withPresence('components/app_logic/control.cpp')
  assert.match(logic, /app_aws_iot_set_will\(HEARTBEAT_TOPIC_PREFIX "\/\{thing\}\/status",\s*"offline", 1, true\)/)
  assert.match(logic, /app_aws_iot_publish_retained\(status, "online"/)
  const appConsole = read('components/app_console/include/app_console.h')
  assert.match(appConsole, /esp_err_t app_console_read_line\(/)
  assert.match(appConsole, /esp_err_t app_console_read_text\(const char \*prompt, const app_console_text_opts_t \*opts,/)
})

test('mqtt owning Wi-Fi: setters, wrappers and mqtt-setup', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('mqtt-color-light'))
  const src = read('components/app_mqtt/app_mqtt.cpp')
  assert.match(src, /esp_err_t app_mqtt_set_wifi\(const char \*ssid, const char \*password\)\n\{\n    if \(ssid == NULL/)
  assert.match(src, /esp_err_t app_mqtt_set_broker\(/)
  assert.match(src, /\.command = "mqtt-wifi"/)
  assert.match(src, /\.command = "mqtt-setup"/)
  // the commands are wrappers: no NVS write outside the setters
  const wifiCmd = src.slice(src.indexOf('static int mqtt_wifi_cmd'), src.indexOf('static int mqtt_broker_cmd'))
  assert.match(wifiCmd, /app_mqtt_set_wifi\(argv\[1\], argv\[2\]\)/)
  assert.ok(!/nvs_/.test(wifiCmd))
  assert.match(read('components/app_mqtt/include/app_mqtt.h'), /bool app_mqtt_configured\(void\);/)
})

test('mqtt beside Matter: Wi-Fi stays the transport\'s, the setter refuses it, mqtt-setup skips it', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('smart-plug-ha'))
  const src = read('components/app_mqtt/app_mqtt.cpp')
  assert.ok(!src.includes('"mqtt-wifi"'), 'no mqtt-wifi command in shared-network mode')
  assert.match(src, /esp_err_t app_mqtt_set_wifi[\s\S]*?return ESP_ERR_NOT_SUPPORTED;/)
  assert.match(src, /\.command = "mqtt-setup"/)
  assert.match(src, /bool app_mqtt_owns_wifi\(void\)\n\{\n    return false;/)
})

/* ── the board's own button: gestures ────────────────────────────────── */

test('board_button: double click, long press and a factory-reset hold, on the board handle', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-board-light'), { board: true })
  const control = read('components/app_logic/control.cpp')
  for (const hook of ['btn_on_single_click', 'btn_on_double_click', 'btn_on_long_press']) {
    assert.match(control, new RegExp(`__attribute__\\(\\(weak\\)\\) void ${hook}\\(void\\)`), `weak ${hook}`)
  }
  assert.match(control, /iot_button_register_cb\(btn_btn, BUTTON_DOUBLE_CLICK,/)
  assert.match(control, /iot_button_set_param\(btn_btn, BUTTON_SHORT_PRESS_TIME_MS, \(void \*\)\(intptr_t\)350\)/)
  assert.match(control, /btn_lp\.long_press\.press_time = 2000;/)
  assert.match(control, /btn_fr\.long_press\.press_time = 6000;[\s\S]*btn_factory_reset_cb/)
  assert.match(control, /factory reset"\);\s*if \(app_utils_factory_reset\(\) != ESP_OK\)/)
  // still NO pin and no second device on the board's line
  assert.ok(!/app_button_get_or_create|gpio_config/.test(code(control)))
})

test('board_button as it was (single-click toggle): no timing override, no reset, no "no handler" noise', async (t) => {
  const { gen } = setup(t)
  const read = await gen(demo([
    { block: 'drivers/board_led_strip', prefix: 'LED', cfg: { device: 'led_strip', param_id: 'APP_DRIVER_PARAM_POWER' } },
    { block: 'drivers/board_button', prefix: 'BTN', cfg: { device: 'boot_button', target_param: 'APP_DRIVER_PARAM_POWER' } },
  ]), { board: true })
  const control = read('components/app_logic/control.cpp')
  assert.ok(!control.includes('BUTTON_SHORT_PRESS_TIME_MS'), 'the board\'s own click timing is kept')
  assert.ok(!control.includes('factory_reset'), 'no hold-to-reset unless asked for')
  assert.match(control, /#define BTN_SINGLE_CLICK_TOGGLES 1/)
  assert.match(control, /app_driver_set_param\(APP_DRIVER_PARAM_POWER, val, APP_DRIVER_SOURCE_LOCAL\);\s*btn_on_single_click\(\);/)
})

test('board_button makes the device fire a long press as short as the product asks', async (t) => {
  const { gen } = setup(t)
  const read = await gen(demo([
    { block: 'drivers/board_button', prefix: 'KEY', cfg: { device: 'boot_button', long_press_ms: 400, factory_reset_ms: 5000 } },
  ]), { board: true })
  const control = read('components/app_logic/control.cpp')
  // the device-wide time is set before the per-callback registrations, to the shortest hold
  const set = control.indexOf('iot_button_set_param(key_btn, BUTTON_LONG_PRESS_TIME_MS, (void *)(intptr_t)key_dev_lp);')
  const reg = control.indexOf('iot_button_register_cb(key_btn, BUTTON_LONG_PRESS_START')
  assert.ok(set > 0 && reg > set, 'device long-press time set before the callbacks are registered')
  assert.match(control, /int key_dev_lp = 400;\s+if \(5000 > 0 && 5000 < key_dev_lp\) key_dev_lp = 5000;/)
})

test('board_button with no target param leaves every gesture to the product', async (t) => {
  const { gen } = setup(t)
  const read = await gen(demo([
    { block: 'drivers/board_button', prefix: 'KEY', cfg: { device: 'boot_button' } },
  ]), { board: true })
  const control = read('components/app_logic/control.cpp')
  assert.ok(!control.includes('#define KEY_SINGLE_CLICK_TOGGLES'))
  assert.ok(!/app_driver_set_param/.test(control.slice(control.indexOf('key_board_button_cb'))), 'a click toggles nothing')
  assert.match(control, /static void key_click\(void\)\n\{\n    key_on_single_click\(\);\n\}/)
  assert.match(control, /#define KEY_TOGGLE_BEFORE_RESET 0\n/, 'no target: the click is the click, nothing waits for the press end')
  assert.match(control, /static void key_board_button_cb\(void \*arg, void \*usr_data\)\n\{\n    \(void\)arg; \(void\)usr_data;\n    if \(KEY_TOGGLE_BEFORE_RESET\) return;[^\n]*\n    key_click\(\);/)
})

/* ── the board's own LED: colour ─────────────────────────────────────── */

test('board_led_strip renders HSV from the bus when hue is bound', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-board-light'), { board: true })
  const drv = read('components/app_driver/app_driver.cpp')
  assert.match(drv, /#define LED_COLOUR_MODE 1/)
  for (const p of ['HUE', 'SATURATION', 'BRIGHTNESS']) {
    assert.match(drv, new RegExp(`if \\(param_id == APP_DRIVER_PARAM_${p}\\) \\{`), `observes ${p}`)
  }
  // an observer still: it adds no apply case for params it does not own
  assert.ok(!/case APP_DRIVER_PARAM_HUE:/.test(drv))
  assert.match(read('components/app_driver/include/app_driver_types.h'), /APP_DRIVER_PARAM_HUE,/)
})

test('board_led_strip in colour mode is dark until a colour, brightness or on/off write', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-board-light'), { board: true })
  const drv = read('components/app_driver/app_driver.cpp')
  // an on/off param nobody wrote lights the LED only once a colour param was written
  assert.ok(!/if \(!app_driver_param_seen\(APP_DRIVER_PARAM_POWER\)\) lit = true;/.test(drv), 'never lit on defaults alone')
  for (const p of ['HUE', 'BRIGHTNESS']) {
    assert.match(drv, new RegExp(`if \\(!app_driver_param_seen\\(APP_DRIVER_PARAM_POWER\\) && app_driver_param_seen\\(APP_DRIVER_PARAM_${p}\\)\\) lit = true;`))
  }
  // values restored before init are shown by init itself
  assert.match(drv, /\(void\)led_v;\n\s+led_board_strip_render\(\);/)
})

test('board_led_strip without hue stays the on/off fixed-colour indicator', async (t) => {
  const { gen } = setup(t)
  const read = await gen(demo([
    { block: 'drivers/board_led_strip', prefix: 'LED', cfg: { device: 'led_strip', param_id: 'APP_DRIVER_PARAM_POWER' } },
  ]), { board: true })
  const drv = read('components/app_driver/app_driver.cpp')
  assert.ok(!drv.includes('LED_COLOUR_MODE 1'))
  assert.ok(!drv.includes('APP_DRIVER_PARAM_HUE'))
  assert.match(drv, /r = \(uint8_t\)\(\(uint16_t\)16\s+\* s_led_bri \/ 254U\);/)
})

/* ── review fixes ────────────────────────────────────────────────────── */

test('aws_iot_heartbeat: presence is opt-in — without it, no retained will and no retained publish', async (t) => {
  // A retained publish needs iot:RetainPublish, and AWS IoT disconnects a client
  // for a publish its policy refuses. On a heartbeat-only policy, presence ON
  // dropped every session right after connect.
  const { gen } = setup(t)
  const read = await gen(demo([
    { block: 'behaviors/aws_iot_heartbeat', prefix: 'HB', cfg: { topic_prefix: 'zerocode', period_s: 30 } },
  ], ['aws_iot']))
  const logic = code(read('components/app_logic/control.cpp'))
  assert.ok(!logic.includes('app_aws_iot_set_will'), 'no last will by default')
  assert.ok(!logic.includes('app_aws_iot_publish_retained'), 'no retained "online" by default')
  assert.match(logic, /app_aws_iot_publish\(/, 'the heartbeat itself is unchanged')
  // The command topic is subscribed ONCE at init (subscribe is declarative and
  // replayed at every connect), never in the connect handler: a device that has
  // not connected — the emulator — must still reach the handler via aws-inject.
  const onConnected = logic.slice(logic.indexOf('hb_on_connected(void *arg'), logic.indexOf('hb_beat(void *arg'))
  assert.ok(onConnected.length > 0 && !onConnected.includes('app_aws_iot_subscribe'), 'no subscribe in the connect handler')
  assert.match(logic, /hb_build_topics\(\);\s*esp_err_t hb_sub = app_aws_iot_subscribe\(s_hb_cmd_topic, 1,\s*hb_on_cmd, NULL\);/)
})

test('aws_iot: the connect runs on a snapshot of the config, new Wi-Fi ends the backoff, and a session that does not hold is backed off', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-conn-demo'))
  const agent = code(read('components/app_aws_iot/zc_aws_agent.cpp'))
  // the lock is held only to copy the config, never across the TLS handshake
  assert.match(agent, /if \(!snapshot_config\(&cfg\)\) \{[\s\S]*?\}\s*bool connected = session_connect\(clean_session, &cfg\);/)
  assert.ok(!/zc_aws_cfg_lock\(\);\s*bool connected = session_connect/.test(agent), 'no lock around the connect')
  assert.match(agent, /s_net\.pcClientKey = c->key;/, 'the handshake reads the copy')
  assert.match(agent, /if \(c->key != NULL\) mbedtls_platform_zeroize\(c->key, c->key_len\);/, 'the copied key is wiped')
  assert.match(agent, /if \(xTaskNotifyWait\(0, UINT32_MAX, NULL, pdMS_TO_TICKS\(delay_ms\)\) == pdTRUE\) \{\s*BackoffAlgorithm_InitializeParams/)
  assert.match(agent, /void zc_aws_config_changed\(void\)\s*\{\s*if \(s_task != NULL\) xTaskNotify\(s_task, 1, eSetBits\);/)
  assert.match(agent, /if \(\(xTaskGetTickCount\(\) - started\) >= pdMS_TO_TICKS\(ZC_AWS_STABLE_SESSION_MS\)\) \{\s*BackoffAlgorithm_InitializeParams/)
  const config = code(read('components/app_aws_iot/zc_aws_config.cpp'))
  assert.match(config, /if \(g_zc_aws_wifi_owned\) zc_aws_wifi_reconnect\(\);\s*zc_aws_config_changed\(\);/)
  // a flashed key that does not parse is wiped before it is freed
  const main = code(read('components/app_aws_iot/app_aws_iot.cpp'))
  assert.match(main, /if \(!pem_parses\(key, b, n\)\) \{\s*mbedtls_platform_zeroize\(b, n\);\s*free\(b\);/)
  // the demo stays on a heartbeat-only policy: presence is opt-in
  assert.ok(!code(read('components/app_logic/control.cpp')).includes('app_aws_iot_set_will'))
})

test('app_console_read_text ends a line at a lone CR, and swallows the LF of a CRLF', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-conn-demo'))
  const src = code(read('components/app_console/app_console.cpp'))
  assert.match(src, /if \(after_cr\) \{\s*after_cr = false;\s*if \(c == '\\n'\) continue;\s*\}\s*if \(c == '\\r'\) \{ after_cr = true; c = '\\n'; \}/)
  assert.ok(!/if \(c == '\\r'\) continue;/.test(src), 'a CR is no longer dropped')
})

test('board_led_strip clamps hue, saturation and brightness to 254 (255 wrapped to off)', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-board-light'), { board: true })
  const drv = read('components/app_driver/app_driver.cpp')
  for (const v of ['hue', 'sat', 'bri']) assert.match(drv, new RegExp(`s_led_${v} = led_scale254\\(val\\.u8\\);`), `${v} clamped`)
  assert.match(drv, /static inline uint8_t led_scale254\(uint8_t v\) \{ return v > 254 \? 254 : v; \}/)
})

test('board_button reports a gesture the button component refused, and app_logic links whole-archive', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-board-light'), { board: true })
  const control = read('components/app_logic/control.cpp')
  assert.match(control, /if \(iot_button_register_cb\(btn_btn, BUTTON_DOUBLE_CLICK, NULL, btn_double_click_cb, NULL\) != ESP_OK\) \{/)
  assert.match(control, /\} else \{\s*ESP_LOGI\(TAG, "btn: factory reset armed/)
  // a hook override in a file of its own is linked, not silently dropped
  assert.match(read('components/app_logic/CMakeLists.txt'), /idf_component_register\([\s\S]*WHOLE_ARCHIVE[\s\S]*\)/)
})

test('mqtt-setup: Enter keeps a broker credential, "-" clears it', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('mqtt-color-light'))
  const src = read('components/app_mqtt/app_mqtt.cpp')
  assert.match(src, /Broker username \(Enter keeps, - for none\)/)
  assert.match(src, /if \(strcmp\(b, "-"\) == 0\) b\[0\] = 0;\s*else if \(!b\[0\]\) strlcpy\(b, s_user, sizeof\(b\)\);/)
  assert.match(src, /if \(strcmp\(c, "-"\) == 0\) c\[0\] = 0;\s*else if \(!c\[0\]\) strlcpy\(c, s_mqtt_pass, sizeof\(c\)\);/)
})

test('board_led_strip seeds its colour from values the bus already carries', async (t) => {
  const { gen, catalog } = setup(t)
  const read = await gen(await catalog('aws-iot-board-light'), { board: true })
  const drv = read('components/app_driver/app_driver.cpp')
  for (const [p, v] of [['HUE', 'hue'], ['SATURATION', 'sat'], ['BRIGHTNESS', 'bri']]) {
    assert.match(drv, new RegExp(`if \\(app_driver_param_seen\\(APP_DRIVER_PARAM_${p}\\) && app_driver_get_param\\(APP_DRIVER_PARAM_${p}, &led_v\\) == ESP_OK\\) s_led_${v} = led_scale254\\(led_v\\.u8\\);`), `${p} seeded`)
  }
})
