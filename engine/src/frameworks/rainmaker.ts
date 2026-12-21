// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

import type { RenderedInstance } from '../types.js'
import { type CatalogFeatures, collectSlot, CURRENT_CATALOG, refusalShim, indentText, unwrapInitBody } from '../generator-common.js'
import type { FrameworkGlue } from './glue.js'

export function genAppRainmakerCpp(rendered: RenderedInstance[], features: CatalogFeatures = CURRENT_CATALOG): string {
  // Mirror of genAppMatterCpp: each device-type instance's
  // rainmaker_device_create slot becomes its own static init function
  // (isolating locals), called in sequence from app_rainmaker_init().
  const usedDev = new Set<string>()
  const devFns: string[] = []
  const devCalls: string[] = []
  for (const r of rendered) {
    if (!(r.slots['rainmaker_device_create'] ?? '').trim()) continue
    const slug = (r.prefix || r.block.id.split('/').pop() || 'dev').toLowerCase().replace(/[^a-z0-9_]/g, '_')
    let name = slug
    for (let n = 2; usedDev.has(name); n++) name = `${slug}_${n}`
    usedDev.add(name)
    devFns.push(`static esp_err_t zc_${name}_rainmaker_device_init(esp_rmaker_node_t *node)\n{\n${indentText(unwrapInitBody(r.slots['rainmaker_device_create']), 4)}\n    return ESP_OK;\n}`)
    devCalls.push(`    if (zc_${name}_rainmaker_device_init(node) != ESP_OK) return ESP_FAIL;`)
  }
  return `#include "app_rainmaker.h"
#include "app_driver.h"
#include "app_config.h"

#include <string.h>
#include <esp_log.h>
#include <esp_event.h>
#include <esp_rmaker_core.h>
#include <esp_rmaker_standard_types.h>
#include <esp_rmaker_standard_params.h>
#include <esp_rmaker_standard_devices.h>
#include <esp_rmaker_common_events.h>
#include <app_network.h>
#include <network_provisioning/manager.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
${collectSlot(rendered, 'rainmaker_includes')}

static const char *TAG = "app_rainmaker";
${refusalShim(features)}
static app_driver_handle_t s_handle = 0;

/* The provisioning payload (see rainmaker_prov_event_cb below). */
static char s_prov_payload[192];
static volatile bool s_prov_pending = false;
static portMUX_TYPE s_prov_lock = portMUX_INITIALIZER_UNLOCKED;

/* The provisioning payload (what the phone app scans), from the node's own
 * APP_NETWORK_EVENT_QR_DISPLAY — registered before app_network_start(), so the
 * first one is caught — until provisioning ends or the claim succeeds. Written
 * on the event task, read by a screen: a spinlock. */

static void rainmaker_prov_event_cb(
    void *arg, esp_event_base_t event_base, int32_t event_id, void *event_data)
{
    (void)arg;
    if (event_base == APP_NETWORK_EVENT && event_id == APP_NETWORK_EVENT_QR_DISPLAY && event_data) {
        taskENTER_CRITICAL(&s_prov_lock);
        strlcpy(s_prov_payload, (const char *)event_data, sizeof(s_prov_payload));
        s_prov_pending = true;
        taskEXIT_CRITICAL(&s_prov_lock);
    } else if ((event_base == NETWORK_PROV_EVENT && event_id == NETWORK_PROV_END) ||
               (event_base == RMAKER_EVENT && event_id == RMAKER_EVENT_CLAIM_SUCCESSFUL)) {
        s_prov_pending = false;
    }
}

bool app_rainmaker_prov_payload(char *out, size_t len)
{
    if (out == NULL || len == 0 || !s_prov_pending) {
        return false;
    }
    taskENTER_CRITICAL(&s_prov_lock);
    const bool fits = strlen(s_prov_payload) < len;
    if (fits) {
        strcpy(out, s_prov_payload);
    }
    taskEXIT_CRITICAL(&s_prov_lock);
    return fits;
}

${collectSlot(rendered, 'rainmaker_statics')}

static void rainmaker_driver_cb(app_driver_param_id_t, app_driver_param_val_t, app_driver_handle_t, void *);

/* Cloud/app write → hardware. Each device-type binding claims its own
 * (device, param) pair and returns; unclaimed writes fall through to OK. */
static esp_err_t rainmaker_write_cases(
    const esp_rmaker_device_t *device,
    const esp_rmaker_param_t *param,
    const esp_rmaker_param_val_t val,
    void *priv_data,
    esp_rmaker_write_ctx_t *ctx)
{
    (void)priv_data;
    if (ctx) {
        ESP_LOGI(TAG, "Write via %s: %s", esp_rmaker_device_cb_src_to_str(ctx->src),
                 esp_rmaker_param_get_name(param));
    }
${collectSlot(rendered, 'rainmaker_write_cb_cases', 4)}
    return ESP_OK;
}

static esp_err_t rainmaker_write_cb(
    const esp_rmaker_device_t *device,
    const esp_rmaker_param_t *param,
    const esp_rmaker_param_val_t val,
    void *priv_data,
    esp_rmaker_write_ctx_t *ctx)
{
    app_driver_take_refusal(NULL);
    esp_err_t err = rainmaker_write_cases(device, param, val, priv_data, ctx);
    /* A command the param's guard refused was echoed as done by its case:
     * report the real value after it (app_driver_take_refusal). */
    app_driver_param_id_t zc_refused;
    if (app_driver_take_refusal(&zc_refused) && app_driver_param_seen(zc_refused)) {
        app_driver_param_val_t zc_now = {};
        app_driver_get_param(zc_refused, &zc_now);
        rainmaker_driver_cb(zc_refused, zc_now, APP_DRIVER_SOURCE_LOCAL, NULL);
    }
    return err;
}

/* Hardware/param bus → cloud. The registry doesn't notify the source
 * solution, so writes we made ourselves in rainmaker_write_cb don't echo. */
static void rainmaker_driver_cb(
    app_driver_param_id_t param_id,
    app_driver_param_val_t val,
    app_driver_handle_t source,
    void *ctx)
{
    (void)source;
    (void)ctx;
${collectSlot(rendered, 'rainmaker_driver_cb_cases', 4)}
}

/* Provisioning / RainMaker / network lifecycle events (default event loop).
 * Behavior blocks contribute rainmaker_event_cases keyed on
 * (event_base, event_id) — e.g. NETWORK_PROV_EVENT / RMAKER_COMMON_EVENT. */
static void rainmaker_app_event_cb(
    void *arg, esp_event_base_t event_base, int32_t event_id, void *event_data)
{
    (void)arg;
    (void)event_data;
${collectSlot(rendered, 'rainmaker_event_cases', 4)}
}

${devFns.join('\n\n')}

esp_err_t app_rainmaker_init(void)
{
    s_handle = app_driver_register_solution("rainmaker", rainmaker_driver_cb, NULL);

    /* Network stack first: RainMaker core needs Wi-Fi initialized before
     * esp_rmaker_node_init (self-claiming reads the MAC). */
    app_network_init();

    /* After app_network_init, which creates the default event loop: a handler
     * registered before it is refused (ESP_ERR_INVALID_STATE). A refused one
     * only costs the provisioning payload, so it is logged, never fatal. */
    if (esp_event_handler_register(APP_NETWORK_EVENT, APP_NETWORK_EVENT_QR_DISPLAY, rainmaker_prov_event_cb, NULL) != ESP_OK ||
        esp_event_handler_register(NETWORK_PROV_EVENT, NETWORK_PROV_END, rainmaker_prov_event_cb, NULL) != ESP_OK ||
        esp_event_handler_register(RMAKER_EVENT, RMAKER_EVENT_CLAIM_SUCCESSFUL, rainmaker_prov_event_cb, NULL) != ESP_OK) {
        ESP_LOGE(TAG, "provisioning payload handler not registered: app_rainmaker_prov_payload() stays NULL");
    }

    /* RainMaker's own SNTP client: wall-clock time for anything the product
     * keys on it (schedules, daily budgets, night windows, timestamps).
     * Without it time() sits at the 1970 epoch and every such feature
     * silently misbehaves. */
    esp_rmaker_config_t rainmaker_cfg = {
        .enable_time_sync = true,
    };
    esp_rmaker_node_t *node = esp_rmaker_node_init(
        &rainmaker_cfg, "ZeroCode Device", "Device");
    if (!node) {
        ESP_LOGE(TAG, "Failed to init RainMaker node");
        return ESP_FAIL;
    }

${devCalls.join('\n')}

    /* The standard service every product gets: the time zone the phone sets. */
    esp_rmaker_timezone_service_enable();
${nodeAttributes(rendered)}
    /* Node-level features contributed by behavior blocks (OTA, services, …) */
${collectSlot(rendered, 'rainmaker_node_init', 4)}

    esp_event_handler_register(NETWORK_PROV_EVENT, ESP_EVENT_ANY_ID, rainmaker_app_event_cb, NULL);
    esp_event_handler_register(RMAKER_EVENT, ESP_EVENT_ANY_ID, rainmaker_app_event_cb, NULL);
    esp_event_handler_register(RMAKER_COMMON_EVENT, ESP_EVENT_ANY_ID, rainmaker_app_event_cb, NULL);

    ESP_ERROR_CHECK(esp_rmaker_start());

    /* Starts BLE/SoftAP provisioning via the ESP RainMaker phone app when
     * unprovisioned; connects directly on subsequent boots. */
${provisioningStart(rendered)}
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Failed to start network: %s", esp_err_to_name(err));
        return err;
    }
    ESP_LOGI(TAG, "RainMaker initialized");
    return ESP_OK;
}
`
}

/**
 * Node attributes a behavior block adds (rainmaker_node_attributes), after the
 * devices and before the node-level features. Nothing at all when no block
 * fills the slot, so such a product's glue is what it always was.
 */
function nodeAttributes(rendered: RenderedInstance[]): string {
  const attrs = collectSlot(rendered, 'rainmaker_node_attributes', 4)
  return attrs ? `\n    /* Node attributes contributed by behavior blocks (the product's identity, …) */\n${attrs}\n` : ''
}

/**
 * The provisioning start. A behavior may set the proof of possession
 * (rainmaker_prov_pop, which sets zc_pop_type); without one it is random at
 * every boot, written exactly as before.
 */
function provisioningStart(rendered: RenderedInstance[]): string {
  const pop = collectSlot(rendered, 'rainmaker_prov_pop', 4)
  if (!pop) return '    esp_err_t err = app_network_start(POP_TYPE_RANDOM);'
  return `    auto zc_pop_type = POP_TYPE_RANDOM;\n${pop}\n    esp_err_t err = app_network_start(zc_pop_type);`
}

export const rainmakerGlue: FrameworkGlue = {
  id: 'rainmaker',
  files(ctx) {
    const { rendered, features } = ctx
    return [{ path: 'components/app_rainmaker/app_rainmaker.cpp', content: genAppRainmakerCpp(rendered, features) }]
  },
}
