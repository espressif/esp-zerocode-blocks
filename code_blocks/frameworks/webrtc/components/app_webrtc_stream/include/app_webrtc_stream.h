/**
 * ZeroCode AI - WebRTC Camera Framework
 *
 * AWS Kinesis Video Streams WebRTC streaming (H.264 video + Opus audio) built
 * on the ESP-IDF port of the Amazon KVS WebRTC SDK.
 *
 * app_webrtc_stream.cpp is generated (engine/src/frameworks/webrtc.ts) as a thin
 * shell that hands the product's webrtc_* slots to the hand-written core,
 * webrtc_stream_core.cpp.
 */

#pragma once

#include <esp_err.h>
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Run `fn(arg)` on a task with an INTERNAL-RAM stack and block until it returns.
 *
 * WHY THIS EXISTS. The KVS SDK gives its own tasks stacks in PSRAM — the
 * `webrtc_run` task that drives the first signaling connect
 * (heap_caps_calloc_prefer(..., MALLOC_CAP_SPIRAM, ...) in app_webrtc.c), the
 * esp_work_queue task, and every THREAD_CREATE_EX_EXT thread (`reconnecter`,
 * `receiveLwsMsg`). Those are the contexts that invoke `webrtc_*` slot
 * code. Reading flash disables the cache that PSRAM is reached through, so ANY
 * NVS or flash access from such a task aborts:
 *
 *     assert failed: spi_flash_disable_interrupts_caches_and_other_cpu
 *                    cache_utils.c:127
 *
 * It builds and links clean, so only running it on hardware catches it. Route
 * flash work — reading a certificate, esp_rmaker_factory_get(), nvs_get_*() —
 * through here.
 *
 * Runs on the framework's `webrtc_boot` task, which stays resident after
 * bring-up for exactly this purpose. Calls are serialised. Calling this FROM
 * that task (i.e. from a `webrtc_init` / post_init slot) runs `fn`
 * inline instead of deadlocking.
 *
 * NOT SERVED UNTIL BRING-UP FINISHES. The worker only reaches its dispatch loop
 * after the network wait, SNTP, app_webrtc_init() and app_webrtc_run() — together
 * easily 30 s on a cold boot. A request made before that is queued and does
 * eventually run, but it can spend most of `timeout_ms` waiting; the call logs a
 * warning when it hits this window. The framework's own credential fetch goes
 * through here too, so a fetch KVS makes during bring-up waits the same way.
 *
 * @param fn          Work to run. Must not block for longer than `timeout_ms`.
 * @param arg         Passed through to `fn`.
 * @param stack_bytes What `fn` needs. Checked against what the worker can
 *                    actually lend — its stack minus a reserve for its own
 *                    frames, i.e. strictly less than the full 8 KB —
 *                    ESP_ERR_INVALID_SIZE if it does not fit. It does not size
 *                    anything; no task is created per call.
 * @param timeout_ms  Budget for the WHOLE call (enqueue plus completion), not
 *                    per wait.
 *
 * @return ESP_OK on completion; ESP_ERR_INVALID_SIZE, ESP_ERR_INVALID_STATE
 *         (framework not started), ESP_ERR_NO_MEM, or ESP_ERR_TIMEOUT.
 *
 * ON ESP_ERR_TIMEOUT THE WORKER MAY STILL BE RUNNING `fn`. The caller must NOT
 * free `arg` on that path — refcount it, or leak it deliberately.
 */
esp_err_t zc_webrtc_run_on_internal_stack(void (*fn)(void *), void *arg,
                                              uint32_t stack_bytes,
                                              uint32_t timeout_ms);

/**
 * Bring up the WebRTC camera pipeline.
 *
 * Returns immediately: reads the flashed identity, registers the webrtc-*
 * console commands and spawns
 * a bootstrap task that performs the blocking work (Wi-Fi/provisioning wait,
 * SPIFFS mount, SNTP sync) before initializing and running the KVS stack.
 *
 * Safe to call from app_main() ahead of app_logic_init() / app_console_init(),
 * which is where the generator places it.
 */
esp_err_t app_webrtc_stream_init(void);

/* ── The device's AWS identity ─────────────────────────────────────────
 *
 * The camera signs in to AWS with an AWS IoT certificate: the IoT credential
 * provider exchanges it (mutual TLS) for short-lived AWS credentials scoped by
 * a role alias, and KVS signaling runs on those. The identity is device data
 * (block.yml device_data:), written into the fctry partition when the device is
 * flashed and read once, at start; it has no setter — a new identity is a
 * reflash. Wi-Fi is the console's, through the setter below.
 */

/** Wi-Fi network, stored by the Wi-Fi driver. Only when this framework owns
 *  Wi-Fi; with another network owner (RainMaker...) ESP_ERR_NOT_SUPPORTED.
 *  ESP_ERR_INVALID_ARG for an empty SSID, ESP_ERR_INVALID_SIZE when it does not
 *  fit. */
esp_err_t app_webrtc_set_wifi(const char *ssid, const char *password);
/** Endpoint, thing, role alias, certificate and key were all flashed. */
bool app_webrtc_configured(void);

/** Viewers connected right now (peer connections established and not yet
 *  closed). 0 when nobody is watching. Safe from any task. */
int app_webrtc_viewer_count(void);

#ifdef __cplusplus
}
#endif
