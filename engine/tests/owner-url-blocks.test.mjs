// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// behaviors/webhook_post and behaviors/http_json_poll, and the owner's-URL
// helper they share (service_client_url.c): their own sources compiled for
// the host and run, with a stand-in for net_client that records what it is
// given. The JSON reader is the real one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const B = join(ROOT, 'code_blocks/behaviors')
const CC = process.env.CC ?? 'cc'
const dir = mkdtempSync(join(tmpdir(), 'zc-url-blocks-'))

writeFileSync(join(dir, 'esp_err.h'), `#pragma once
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NO_MEM 0x101
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_INVALID_STATE 0x103
#define ESP_ERR_INVALID_SIZE 0x104
#define ESP_ERR_NOT_FOUND 0x105
const char *esp_err_to_name(esp_err_t e);
`)
writeFileSync(join(dir, 'esp_log.h'), `#pragma once
#define ESP_LOGE(tag, ...) ((void)(tag))
#define ESP_LOGW(tag, ...) ((void)(tag))
#define ESP_LOGI(tag, ...) ((void)(tag))
`)
writeFileSync(join(dir, 'main.c'), `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "service_client_internal.h"
#include "webhook_post.h"
#include "http_json_poll.h"

const char *esp_err_to_name(esp_err_t e) { return e == ESP_OK ? "ESP_OK" : e == ESP_ERR_INVALID_ARG ? "ESP_ERR_INVALID_ARG" : "ESP_ERR"; }

/* net_client, as far as these sources use it. */
struct net_client_auth { char text[1024]; };
static net_client_dest_cfg_t s_dest;
static net_client_handler_cfg_t s_handler;
static const char *s_url;
bool net_client_fixture_mode(void) { return false; }
esp_err_t net_client_auth_path_prefix(net_client_auth_t *a, const char *text)
{
    if (text[0] != '/') return ESP_ERR_INVALID_ARG; /* net_client.c's own rule */
    snprintf(a->text, sizeof(a->text), "%s", text);
    return ESP_OK;
}
esp_err_t net_client_register(const net_client_dest_cfg_t *cfg, net_client_dest_t *out) { s_dest = *cfg; *out = (net_client_dest_t)&s_dest; return ESP_OK; }
esp_err_t net_client_handler_register(const net_client_handler_cfg_t *cfg) { s_handler = *cfg; return ESP_OK; }
esp_err_t net_client_submit(const net_client_request_t *q)
{
    printf("submit resp_max=%u durable=%d once=%d content_type=%s body=%.*s\\n", (unsigned)q->resp_max, q->durable, q->once,
           q->content_type ? q->content_type : "-", (int)q->body_len, q->body ? (const char *)q->body : "");
    return ESP_OK;
}
esp_err_t svc_secret(const char *ns, const char *key, char *out, size_t cap)
{
    (void)ns; (void)key;
    if (s_url == NULL || !*s_url) return ESP_ERR_NOT_FOUND;
    if (strlen(s_url) >= cap) return ESP_ERR_INVALID_SIZE;
    strcpy(out, s_url);
    return ESP_OK;
}
esp_err_t svc_outcome_err(const net_client_result_t *r) { return r->outcome == NET_CLIENT_OK ? ESP_OK : ESP_FAIL; }
void *svc_test_begin(void) { return NULL; }
void svc_test_done(void *t) { (void)t; }
void svc_test_wait(const char *cmd) { (void)cmd; }

static void publish(bool ok, int64_t v) { printf("publish ok=%d value=%lld\\n", ok, (long long)v); }

int main(int argc, char **argv)
{
    (void)argc;
    s_url = argv[2];
    if (!strcmp(argv[1], "url")) {
        service_url_t u = { .id = "wh.t", .ns = "n", .key = "k" };
        esp_err_t err = service_url_register(&u);
        if (err != ESP_OK) { printf("register=%s\\n", esp_err_to_name(err)); return 0; }
        struct net_client_auth a = { "" };
        err = s_dest.auth(&a, s_dest.auth_ctx);
        printf("base=%s tail=%s auth=%s\\n", s_dest.base_url, a.text, esp_err_to_name(err));
    } else if (!strcmp(argv[1], "hook")) {
        webhook_post_t w = { .url = { .id = "wh.t", .ns = "n", .key = "k" }, .body = argv[3], .content_type = "application/json",
                             .durable = true, .is_bool = !strcmp(argv[4], "bool") };
        webhook_post_init(&w);
        webhook_post_send(&w, atoll(argv[5]), !strcmp(argv[6], "test"));
    } else {
        http_json_poll_t p = { .url = { .id = "jp.t", .ns = "n", .key = "k" }, .json_path = argv[3], .scale = atof(argv[4]),
                               .min = atoll(argv[5]), .max = atoll(argv[6]), .publish = publish };
        http_json_poll_init(&p);
        http_json_poll_fetch(&p, false);
        net_client_result_t r = { .outcome = argv[7][0] ? NET_CLIENT_OK : NET_CLIENT_NETWORK, .final = true, .http_status = argv[7][0] ? 200 : 0,
                                  .body = argv[7], .body_len = strlen(argv[7]) };
        s_handler.on_result(&r, s_handler.ctx);
    }
    return 0;
}
`)
const inc = ['net_client/src', 'service_client/src', 'webhook_post/src', 'http_json_poll/src'].flatMap((d) => ['-I', join(B, d)])
execFileSync(CC, ['-std=gnu11', '-Wall', '-Wextra', '-I', dir, ...inc, '-o', join(dir, 'a'), join(dir, 'main.c'),
  join(B, 'service_client/src/service_client_url.c'), join(B, 'service_client/src/service_client_json.c'),
  join(B, 'webhook_post/src/webhook_post.c'), join(B, 'http_json_poll/src/http_json_poll.c'), '-lm'], { stdio: 'pipe' })
const run = (...args) => execFileSync(join(dir, 'a'), args.map(String)).toString().trim()

test("the owner's URL: the host is the destination, everything after it is the credential", () => {
  assert.equal(run('url', 'https://hooks.example.com/services/T0/B1?x=1'), 'base=https://hooks.example.com tail=/services/T0/B1?x=1 auth=ESP_OK')
  assert.equal(run('url', 'https://ntfy.example.com'), 'base=https://ntfy.example.com tail=/ auth=ESP_OK')
  assert.equal(run('url', 'http://plain.example.com/x'), 'register=ESP_ERR_INVALID_ARG')
  assert.equal(run('url', ''), 'register=ESP_ERR')
})

test("the owner's URL: a query with no path is sent as /?query, and a fragment is never sent", () => {
  // The tail must start with '/': without one net_client refused the
  // credential and every request waited for ever, with one warning.
  assert.equal(run('url', 'https://api.example.com?key=1'), 'base=https://api.example.com tail=/?key=1 auth=ESP_OK')
  assert.equal(run('url', 'https://api.example.com#top'), 'base=https://api.example.com tail=/ auth=ESP_OK')
  assert.equal(run('url', 'https://api.example.com/a?b=1#top'), 'base=https://api.example.com tail=/a?b=1 auth=ESP_OK')
})

test('webhook_post: {value} is filled in once, as a number or true / false', () => {
  const U = 'https://h.example.com/x'
  assert.match(run('hook', U, '{"level": {value}, "text": "{value}"}', 'u8', 215, 'fire'), /durable=1 once=0 content_type=application\/json body=\{"level": 215, "text": "\{value\}"\}$/)
  assert.match(run('hook', U, '{"on": {value}}', 'bool', 1, 'fire'), /body=\{"on": true\}$/)
  assert.match(run('hook', U, '{"on": {value}}', 'bool', 0, 'fire'), /body=\{"on": false\}$/)
  assert.match(run('hook', U, 'n={value}', 'i16', -32768, 'fire'), /body=n=-32768$/)
  assert.match(run('hook', U, 'pressed', 'u8', 3, 'fire'), /body=pressed$/)
  // The console test is one attempt and is never kept on flash.
  assert.match(run('hook', U, 'pressed', 'u8', 3, 'test'), /durable=0 once=1 /)
})

test('http_json_poll: the number at the path is scaled, rounded and held to what the param can carry', () => {
  const U = 'https://h.example.com/x'
  const poll = (...a) => run('poll', U, ...a).split('\n')
  assert.deepEqual(poll('current.temperature_2m', 10, -32768, 32767, '{"current": {"temperature_2m": 21.5}}'), [
    'submit resp_max=4096 durable=0 once=0 content_type=- body=', 'publish ok=1 value=215'])
  assert.equal(poll('items[1].n', 1, 0, 255, '{"items": [{"n": 1}, {"n": "42"}]}')[1], 'publish ok=1 value=42')
  assert.equal(poll('t', 1, -32768, 32767, '{"t": -3.5}')[1], 'publish ok=1 value=-4')
  // Outside the param's range, not a number, not there, and no answer: a failed read.
  assert.equal(poll('n', 1, 0, 255, '{"n": 256}')[1], 'publish ok=0 value=0')
  assert.equal(poll('n', 100, -32768, 32767, '{"n": 400}')[1], 'publish ok=0 value=0')
  assert.equal(poll('n', 1, 0, 255, '{"n": "warm"}')[1], 'publish ok=0 value=0')
  assert.equal(poll('n', 1, 0, 255, '{"m": 1}')[1], 'publish ok=0 value=0')
  assert.equal(poll('n', 1, 0, 255, '')[1], 'publish ok=0 value=0')
})

/* ── cfg that is written into the source ─────────────────────────────────── */

const eng = await import(join(ROOT, 'engine/dist/index.js'))
const templatesDir = join(dir, 'templates')
execFileSync('python3', [join(ROOT, 'scripts/assemble_blocks.py'), '--out', join(templatesDir, 'code_blocks'),
  '--products-out', join(templatesDir, 'product_configurations')], { stdio: 'ignore' })
const paths = { templatesDir, baseFirmwareDir: join(ROOT, 'base_firmware') }
const blocks = new Map((await eng.listAllBlocks(paths)).map((b) => [b.id, b.block]))
const baseDefaults = await eng.loadBaseDefaults(paths.baseFirmwareDir)

function cfgErrors(block, cfg) {
  const product = {
    id: 'cfg-probe', name: 'probe', description: 'd', keywords: [], frameworks: [],
    instances: [{ block: 'behaviors/wifi_station', prefix: 'WIFI', cfg: {} }, { block, prefix: 'X', cfg }],
  }
  return eng.validateProduct(product, blocks, { board: null, baseDefaults }).errors.map((e) => e.message).filter((m) => /does not match/.test(m))
}

test('webhook_post: cfg that would end its C string or raw string early is refused', () => {
  const ok = { trigger_param: 'APP_DRIVER_PARAM_T', body: '{"text": "It is {value}", "list": [1, 2]}\nsecond line' }
  assert.deepEqual(cfgErrors('behaviors/webhook_post', ok), [])
  assert.deepEqual(cfgErrors('behaviors/webhook_post', { ...ok, content_type: 'text/plain; charset=utf-8', durable: true }), [])
  const refused = (cfg, param) => assert.match(cfgErrors('behaviors/webhook_post', { ...ok, ...cfg }).join('\n'), new RegExp(`cfg\\.${param}=`))
  refused({ content_type: 'a"; abort(); (void)"' }, 'content_type')
  refused({ content_type: 'text/plain\\' }, 'content_type')
  refused({ body: 'x)zc_body"; abort(); R"zc_body(' }, 'body')
  refused({ durable: 'true; abort()' }, 'durable')
})

test('http_json_poll: cfg that would end its C string early, or is not a number, is refused', () => {
  const ok = { value_param: 'APP_DRIVER_PARAM_V', json_path: 'items[0].current.temperature_2m' }
  assert.deepEqual(cfgErrors('behaviors/http_json_poll', ok), [])
  assert.deepEqual(cfgErrors('behaviors/http_json_poll', { ...ok, scale: 0.1, interval_s: 600, fixture: '{"items": [{"current": {"temperature_2m": 21.5}}]}' }), [])
  assert.deepEqual(cfgErrors('behaviors/http_json_poll', { ...ok, scale: -10, json_path: '[2]' }), [])
  const refused = (cfg, param) => assert.match(cfgErrors('behaviors/http_json_poll', { ...ok, ...cfg }).join('\n'), new RegExp(`cfg\\.${param}=`))
  refused({ json_path: 'a"; abort(); (void)"' }, 'json_path')
  refused({ json_path: 'a b' }, 'json_path')
  refused({ scale: '1; abort()' }, 'scale')
  refused({ interval_s: '0; abort()' }, 'interval_s')
  refused({ fixture: '{})zc_body"; abort(); R"zc_body(' }, 'fixture')
})
