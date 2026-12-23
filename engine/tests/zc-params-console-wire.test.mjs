// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// behaviors/zc_params_console against a simulated RainMaker node: every
// answer is one line of valid JSON whatever a string param holds; a set naming
// a device or param the node does not have, a read-only param or a value of
// the wrong type is refused before it reaches RainMaker; the params are read
// on RainMaker's work queue, never on the console task; and a set too long for
// the console line is refused as such, not taken for bad JSON.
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
const SLOTS = join(ROOT, 'code_blocks/behaviors/zc_params_console/slots')
const fill = (f) => eng.__substituteForTest(readFileSync(join(SLOTS, f), 'utf8'), { prefix: 'ZC', prefix_lc: 'zc', cfg: {} })

const HARNESS = (defines, statics) => String.raw`
#include <math.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
${defines}
/* FreeRTOS, as far as the block uses it. */
typedef void *TaskHandle_t;
typedef int *SemaphoreHandle_t;
typedef int portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(m) ((void)(m))
#define portEXIT_CRITICAL(m) ((void)(m))
#define pdTRUE 1
#define pdPASS 1
#define portMAX_DELAY 0xffffffff
#define tskIDLE_PRIORITY 0
#define pdMS_TO_TICKS(x) (x)
static SemaphoreHandle_t xSemaphoreCreateBinary(void) { return (int *)calloc(1, sizeof(int)); }
static void vSemaphoreDelete(SemaphoreHandle_t s) { free(s); }
static int xSemaphoreGive(SemaphoreHandle_t s) { *s = 1; return pdTRUE; }
static int xSemaphoreTake(SemaphoreHandle_t s, uint32_t) { int was = *s; *s = 0; return was; }
static void vTaskDelay(uint32_t) {}
static int xTaskCreate(void (*)(void *), const char *, int, void *, int, TaskHandle_t *t) { *t = (void *)1; return pdPASS; }
/* RainMaker, as far as the block uses it. */
typedef enum { RMAKER_VAL_TYPE_INVALID = 0, RMAKER_VAL_TYPE_BOOLEAN, RMAKER_VAL_TYPE_INTEGER, RMAKER_VAL_TYPE_FLOAT, RMAKER_VAL_TYPE_STRING, RMAKER_VAL_TYPE_OBJECT, RMAKER_VAL_TYPE_ARRAY } esp_rmaker_val_type_t;
struct esp_rmaker_param_val_t { esp_rmaker_val_type_t type; union { bool b; int i; float f; char *s; } val; };
typedef enum { ESP_RMAKER_REQ_SRC_LOCAL = 5 } esp_rmaker_req_src_t;
struct esp_rmaker_param_t { const char *name; bool writable; esp_rmaker_param_val_t val; };
struct esp_rmaker_device_t { const char *name; std::vector<esp_rmaker_param_t *> params; };
struct esp_rmaker_node_t { int x; };
static esp_rmaker_node_t g_node;
static std::vector<esp_rmaker_device_t *> g_devs;
/* Reads of the params on the work queue, and anywhere else. */
static bool g_in_wq = false;
static int g_reads_off_wq = 0;
static void read_here() { if (!g_in_wq) g_reads_off_wq++; }
typedef void (*esp_rmaker_work_fn_t)(void *);
/* RainMaker's own start task is first on the queue and holds it until the
 * device has a network: while held, a job queued behind it does not run. */
static bool g_wq_held = false;
static esp_err_t esp_rmaker_work_queue_add_task(esp_rmaker_work_fn_t fn, void *arg) { if (g_wq_held) return ESP_OK; g_in_wq = true; fn(arg); g_in_wq = false; return ESP_OK; }
static const esp_rmaker_node_t *esp_rmaker_get_node(void) { return &g_node; }
static esp_rmaker_device_t *esp_rmaker_node_get_device_by_name(const esp_rmaker_node_t *, const char *n) { for (auto *d : g_devs) if (!strcmp(d->name, n)) return d; return nullptr; }
static esp_rmaker_param_t *esp_rmaker_device_get_param_by_name(const esp_rmaker_device_t *d, const char *n) { for (auto *p : d->params) if (!strcmp(p->name, n)) return p; return nullptr; }
static char *esp_rmaker_device_get_name(const esp_rmaker_device_t *d) { return (char *)d->name; }
static char *esp_rmaker_param_get_name(const esp_rmaker_param_t *p) { return (char *)p->name; }
static esp_rmaker_param_val_t *esp_rmaker_param_get_val(esp_rmaker_param_t *p) { read_here(); return &p->val; }
/* RainMaker's own JSON, as its json_generator writes it: string values as they are. */
static char *rm_json(bool config)
{
    std::string o = "{";
    if (config) o += "\"node_id\":\"n1\",\"info\":{\"name\":\"Lamp\",\"fw_version\":\"1\"},\"attributes\":[{\"name\":\"zc_product\",\"value\":\"lamp\"}],\"devices\":[";
    for (size_t i = 0; i < g_devs.size(); i++) {
        auto *d = g_devs[i];
        if (i) o += ",";
        if (config) o += std::string("{\"name\":\"") + d->name + "\",\"type\":\"esp.device.light\",\"params\":[";
        else o += std::string("\"") + d->name + "\":{";
        for (size_t k = 0; k < d->params.size(); k++) {
            auto *p = d->params[k];
            if (k) o += ",";
            if (config) { o += std::string("{\"name\":\"") + p->name + "\",\"data_type\":\"x\",\"properties\":[\"read\"" + (p->writable ? ",\"write\"" : "") + "],\"bounds\":{\"min\":0,\"max\":100}}"; continue; }
            o += std::string("\"") + p->name + "\":";
            char n[32];
            switch (p->val.type) {
            case RMAKER_VAL_TYPE_BOOLEAN: o += p->val.val.b ? "true" : "false"; break;
            case RMAKER_VAL_TYPE_INTEGER: snprintf(n, sizeof n, "%d", p->val.val.i); o += n; break;
            case RMAKER_VAL_TYPE_FLOAT: snprintf(n, sizeof n, "%.5f", p->val.val.f); o += n; break;
            case RMAKER_VAL_TYPE_STRING: o += std::string("\"") + p->val.val.s + "\""; break;
            default: o += p->val.val.s; break;
            }
        }
        o += config ? "]}" : "}";
    }
    o += config ? "]}" : "}";
    return strdup(o.c_str());
}
extern "C" char *esp_rmaker_get_node_config(void) { read_here(); return rm_json(true); }
extern "C" char *esp_rmaker_get_node_params(void) { read_here(); return rm_json(false); }
static int g_sets = 0;
extern "C" esp_err_t esp_rmaker_handle_set_params(char *, size_t, esp_rmaker_req_src_t) { g_sets++; return ESP_OK; }
${statics}
/* ESP-IDF's console: the line cut to its buffer, then split in place, with
   \" and \\ undone inside quotes. */
static void run(const char *line_in)
{
    static char line[APP_CONSOLE_LINE_MAX];
    snprintf(line, sizeof line, "%s", line_in);
    char *argv[32];
    int argc = 0;
    char *w = line, *r = line;
    while (*r) {
        while (*r == ' ') r++;
        if (!*r) break;
        argv[argc++] = w;
        bool q = false;
        while (*r && (q || *r != ' ')) {
            if (*r == '"') { q = !q; r++; continue; }
            if (q && *r == '\\' && (r[1] == '"' || r[1] == '\\')) r++;
            *w++ = *r++;
        }
        if (*r) r++;
        *w++ = '\0';
    }
    zc_cmd(argc, argv);
    fflush(stdout);
}
static esp_rmaker_param_t *param(const char *name, bool writable, esp_rmaker_val_type_t t) { auto *p = new esp_rmaker_param_t(); p->name = name; p->writable = writable; p->val.type = t; return p; }
int main(int argc, char **argv)
{
    auto *light = new esp_rmaker_device_t{"Light", {}};
    auto *power = param("Power", true, RMAKER_VAL_TYPE_BOOLEAN); power->val.val.b = true;
    auto *bri = param("Brightness", true, RMAKER_VAL_TYPE_INTEGER); bri->val.val.i = 40;
    auto *label = param("Label", true, RMAKER_VAL_TYPE_STRING);
    /* A value the firmware set, with a quote, a backslash, a newline and a control character. */
    label->val.val.s = strdup("say \"hi\"\\ now\nnext\x01");
    auto *note = param("Note", true, RMAKER_VAL_TYPE_STRING);
    /* A value that came in through a set: RainMaker keeps the JSON text. */
    note->val.val.s = strdup("a \\\"b\\\" \\u00e9");
    auto *temp = param("Temp", false, RMAKER_VAL_TYPE_FLOAT); temp->val.val.f = 21.5f;
    light->params = { power, bri, label, note, temp };
    g_devs = { light };
    /* What the node-init slot does after registering the command; "@held" as
     * the first line is a device with no network yet, where it never runs. */
    g_wq_held = argc > 1 && !strcmp(argv[1], "@held");
    esp_rmaker_work_queue_add_task(zc_wq_mark, nullptr);
    for (int i = g_wq_held ? 2 : 1; i < argc; i++) run(argv[i]);
    printf("SETS %d OFFWQ %d\n", g_sets, g_reads_off_wq);
    return 0;
}
`

function build(t) {
  const dir = mkdtempSync(join(tmpdir(), 'zc-pc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'main.cpp'), HARNESS(fill('config_defines.h'), fill('rainmaker_statics.c')))
  execFileSync(CXX, ['-std=c++17', '-Wall', '-Werror', '-Wno-unused-function', '-o', join(dir, 'a.out'), join(dir, 'main.cpp')], { stdio: 'pipe' })
  return (...lines) => {
    const out = execFileSync(join(dir, 'a.out'), lines, { encoding: 'utf8' })
    const answers = []
    let tail = ''
    for (const l of out.split('\n')) {
      if (l.startsWith('ZC1 ')) answers.push(JSON.parse(l.slice(4)))
      else if (l.startsWith('SETS')) tail = l
      else if (l) answers.push({ stray: l })
    }
    return { answers, tail }
  }
}

/* The studio's own encoding of a set (console-wire.ts consoleArg). */
const consoleArg = (text) => `"${text.replace(/[\\"]/g, (c) => `\\${c}`)}"`
const setLine = (tag, patch) => `zc params set ${tag} ${consoleArg(JSON.stringify(patch))}`

test('zc params get: one line of valid JSON whatever a string holds, read on the work queue', { skip: !haveCxx && 'no host C++ compiler' }, (t) => {
  const run = build(t)
  const { answers, tail } = run('zc params get g1')
  assert.equal(answers.length, 1, 'one answer, nothing stray')
  const light = answers[0].params.Light
  assert.equal(answers[0].ok, true)
  assert.equal(light.Label, 'say "hi"\\ now\nnext\u0001')
  assert.equal(light.Note, 'a "b" é', 'a value stored as the JSON it came in reads back as written')
  assert.equal(light.Power, true)
  assert.equal(light.Brightness, 40)
  assert.equal(light.Temp, 21.5)
  assert.equal(tail, 'SETS 0 OFFWQ 0')
})

test('zc params get and set answer on a device with no network yet, where the work queue is held', { skip: !haveCxx && 'no host C++ compiler' }, (t) => {
  const run = build(t)
  const { answers, tail } = run('@held', 'zc params get g1', setLine('s1', { Light: { Brightness: 55 } }), 'zc params get g2')
  assert.deepEqual(answers.map((a) => a.ok), [true, true, true], JSON.stringify(answers))
  assert.equal(answers[0].params.Light.Brightness, 40)
  assert.match(tail, /^SETS 1 /)
})

test('zc params set: a name the node does not have, a read-only param or a wrong type is refused', { skip: !haveCxx && 'no host C++ compiler' }, (t) => {
  const run = build(t)
  const { answers, tail } = run(
    setLine('s1', { Lamp: { Power: false } }),
    setLine('s2', { Light: { Powr: false } }),
    setLine('s3', { Light: { Temp: 3 } }),
    setLine('s4', { Light: { Brightness: 'high' } }),
    setLine('s5', { Light: { Power: false, Label: 'a "quoted" \\ value' } }),
  )
  assert.deepEqual(answers.map((a) => [a.tag, a.ok, a.error]), [
    ['s1', false, 'unknown device'],
    ['s2', false, 'unknown param'],
    ['s3', false, 'param is read-only'],
    ['s4', false, 'wrong type for param'],
    ['s5', true, undefined],
  ])
  assert.equal(tail, 'SETS 1 OFFWQ 0', 'only the good set reaches RainMaker; every check read the params on the work queue')
})

test('zc params set: a 1024-character string fits the console line; a longer line is refused as too long', { skip: !haveCxx && 'no host C++ compiler' }, (t) => {
  const run = build(t)
  const long = 'x'.repeat(1024)
  const cjk = '照'.repeat(1024)
  const quotes = '"'.repeat(1024)
  const { answers } = run(
    setLine('l1', { Light: { Label: long } }),
    setLine('l2', { Light: { Label: cjk } }),
    setLine('l3', { Light: { Label: quotes } }),
  )
  assert.deepEqual(answers.map((a) => [a.tag, a.ok, a.error]), [
    ['l1', true, undefined],
    ['l2', true, undefined],
    ['l3', false, 'line too long for the console'],
  ])
})
