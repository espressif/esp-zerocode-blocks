/**
 * ZeroCode AI - WebRTC Camera Framework — core engine
 *
 * Streams H.264 video + Opus audio to a browser viewer over AWS Kinesis Video
 * Streams WebRTC signaling. Ported from the KVS port's examples/webrtc_classic.
 *
 * Architecture: app_webrtc (facade) + kvs_signaling (AWS KVS WebSocket
 * signaling) + kvs_peer_connection (full WebRTC) + media_stream (capture).
 * Role MASTER, trickle ICE + TURN on, OPUS/H264.
 *
 * This file is HAND-WRITTEN and never generated. Its companion
 * app_webrtc_stream.cpp IS generated (engine/src/frameworks/webrtc.ts) and is
 * deliberately thin: it hosts `webrtc_*` slot contributions from other
 * blocks and hands them here as `webrtc_stream_hooks_t`. Keeping the engine in a
 * real source file means it stays reviewable while the composable surface lives
 * in codegen — see include/webrtc_stream_core.h for the contract.
 *
 * C++ rather than C, for two reasons:
 *   - Convention: every framework component here is app_<id>.cpp, and app_main
 *     plus the generated app_logic sources are C++ too.
 *   - Necessity: base_firmware's app_console.h has no extern "C" guard and
 *     app_console.cpp is built as C++, so app_console_register_cmd() has a
 *     C++-mangled symbol. A C translation unit could not link against it, and we
 *     register the `webrtc-offer` command through it.
 *
 * The KVS headers are extern "C"-guarded except app_storage.h, which is
 * wrapped explicitly below.
 */

#include "webrtc_stream_core.h"
#include "app_webrtc_stream.h"
#include "app_console.h"
#include "zc_webrtc_internal.h"

#include <inttypes.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <esp_console.h>
#include <esp_event.h>
#include <esp_log.h>
#include <esp_netif.h>
#include <freertos/FreeRTOS.h>
#include <freertos/event_groups.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <freertos/task.h>

#include "app_webrtc.h"
#include "app_wifi_prov.h"
#include "app_time.h"
#include "esp_work_queue.h"
#include "kvs_peer_connection.h"
#include "kvs_signaling.h"
/* media_stream is still here for AUDIO — capture and playback. The VIDEO half
 * moved to frameworks/vision, which owns the camera and hands the encoded
 * interface back through zc_camera_encoded_if(). */
#include "media_stream.h"

/* The camera contract. This framework is a TRANSPORT: it does not initialise a
 * camera, does not name a sensor and does not own the encoder. */
#include "app_vision.h"


/* Headers whose implementation is C but which carry no extern "C" guard of their
 * own — without the wrapper these get C++ mangling here and fail to link.
 * (app_storage.c in the port's app_common.) */
extern "C" {
#include "app_storage.h"
}


static const char *TAG = "app_webrtc_stream";

/* Slot contributions from the generated shell. Static lifetime, may be NULL. */
static const webrtc_stream_hooks_t *s_hooks = NULL;

/* Bootstrap task: 8 KB matches what webrtc_classic gives this same code path on
 * the main task. Kept in internal RAM (xTaskCreate) — external-memory stacks are
 * not enabled for this target.
 *
 * It does NOT exit after bring-up. See the deferred-work section below: it stays
 * resident as the framework's internal-RAM worker, because every KVS task that
 * calls into our hooks has a PSRAM stack and therefore cannot touch flash. */
#define WEBRTC_STREAM_BOOT_STACK   8192
#define WEBRTC_STREAM_BOOT_PRIO    5
#define WEBRTC_STREAM_WORK_QUEUE_LEN 4

/* Headroom withheld from deferred work, so `stack_bytes` is checked against what
 * a caller can actually have rather than against the whole stack. The worker is
 * parked in xQueueReceive() when it dispatches, so its own live frames are
 * shallow; 1 KB covers those plus the dispatch frame. Without this the check is
 * vacuous — a caller asking for exactly WEBRTC_STREAM_BOOT_STACK passes it. */
#define WEBRTC_STREAM_WORKER_RESERVE 1024
#define WEBRTC_STREAM_WORK_MAX_STACK (WEBRTC_STREAM_BOOT_STACK - WEBRTC_STREAM_WORKER_RESERVE)

/* ── Deferred work on an internal-RAM stack ──────────────────────────── */

/*
 * The problem this solves, in one line: KVS invokes our hooks from tasks whose
 * stacks live in PSRAM, and a flash read disables the cache that PSRAM is
 * reached through.
 *
 * Contexts that reach `webrtc_*` slot code, all PSRAM-stacked:
 *   webrtc_run       app_webrtc.c — heap_caps_calloc_prefer(.., MALLOC_CAP_SPIRAM, ..)
 *                    Drives the FIRST signaling connect, so the first credential
 *                    fetch lands here.
 *   esp_workq_task   esp_work_queue.c — ESP_WORK_QUEUE_CONFIG_DEFAULT() sets
 *                    .prefer_ext_ram. Drives ICE-config refresh.
 *   reconnecter,     kvs_utils/src/thread.c — THREAD_CREATE_EX_EXT hardcodes
 *   receiveLwsMsg    MALLOC_CAP_SPIRAM.
 *
 * Moving those to internal RAM would mean redirecting the whole
 * THREAD_CREATE_EX_EXT family plus pre-starting the KVS work queue: ~128 KB
 * steady and ~220 KB peak of internal SRAM, dragging in the thread pool and
 * timer queues that never touch flash — and leaning on SDK internals that a
 * bump of the SDK pin (KVS_SDK_REF) could move under us.
 *
 * So we move the work, not the tasks. This bootstrap task already has an
 * internal-RAM stack sized for the network wait, SNTP and KVS init; keeping it
 * alive as a worker costs its 8 KB stack, and nothing else.
 *
 * The request is refcounted rather than stack-allocated in the caller: on
 * timeout the caller returns while the worker may still be running, so whoever
 * releases last frees it. Upstream esp-rainmaker's credentials_provider.c frees
 * it on the caller side, which is a use-after-free (fixed in its MR 684).
 * GCC __atomic builtins, not <stdatomic.h> — this is a C++ translation unit.
 */
typedef struct {
    void (*fn)(void *);
    void             *arg;
    SemaphoreHandle_t done;
    int               refcount;
} webrtc_stream_work_t;

static QueueHandle_t s_work_queue  = NULL;
/* Set for the whole life of the bootstrap task, so the self-call guard in
 * zc_webrtc_run_on_internal_stack() covers hooks that run DURING bring-up
 * (configure_signaling, post_init) as well as after it. Cleared if bring-up
 * aborts, so callers fail fast instead of blocking until their timeout. */
static TaskHandle_t  s_worker_task = NULL;
/* False until the worker actually reaches its dispatch loop, i.e. until bring-up
 * has finished. Requests before that are queued but not served — see the warning
 * in zc_webrtc_run_on_internal_stack(). */
static volatile bool s_worker_serving = false;

static void webrtc_stream_work_release(webrtc_stream_work_t *work)
{
    if (__atomic_fetch_sub(&work->refcount, 1, __ATOMIC_ACQ_REL) != 1) {
        return;
    }
    vSemaphoreDelete(work->done);
    free(work);
}

/* Tail of the bootstrap task. Never returns. */
static void webrtc_stream_serve_deferred_work(void)
{
    ESP_LOGI(TAG, "Bootstrap task resident as the internal-RAM worker");
    s_worker_serving = true;
    for (;;) {
        webrtc_stream_work_t *work = NULL;
        if (xQueueReceive(s_work_queue, &work, portMAX_DELAY) != pdTRUE || work == NULL) {
            continue;
        }
        work->fn(work->arg);
        /* Give first, release second: after the release `work` may be gone. */
        xSemaphoreGive(work->done);
        webrtc_stream_work_release(work);
    }
}

esp_err_t zc_webrtc_run_on_internal_stack(void (*fn)(void *), void *arg,
                                              uint32_t stack_bytes,
                                              uint32_t timeout_ms)
{
    if (fn == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (stack_bytes > WEBRTC_STREAM_WORK_MAX_STACK) {
        ESP_LOGE(TAG, "Deferred work wants a %" PRIu32 "-byte stack; the worker offers %d",
                 stack_bytes, WEBRTC_STREAM_WORK_MAX_STACK);
        return ESP_ERR_INVALID_SIZE;
    }
    /* Already on the worker — enqueueing here would wait on ourselves forever.
     * Reachable from a post_init / webrtc_init slot, deep in the bring-up, so
     * the job runs on top of the frames already there: only if the stack has
     * room for it (the high-water mark is the least free it has had, so this
     * errs on the safe side). The credential fetch (FETCH_STACK, 7168) plus the
     * 1024-byte margin is the worker's whole 8192-byte stack, so a fetch can
     * never take this branch: a block whose post_init triggers one gets
     * ESP_ERR_INVALID_SIZE. The fetch itself needs well under FETCH_STACK
     * (measured: under 3.7 KB on the S3, 3 KB on the P4). */
    if (xTaskGetCurrentTaskHandle() == s_worker_task) {
        UBaseType_t free_bytes = uxTaskGetStackHighWaterMark(NULL) * sizeof(StackType_t);
        if (free_bytes < stack_bytes + 1024) {
            ESP_LOGE(TAG, "Deferred work wants %" PRIu32 " bytes of stack; called from the worker "
                          "itself, which has %u left — do the work directly instead",
                     stack_bytes, (unsigned)free_bytes);
            return ESP_ERR_INVALID_SIZE;
        }
        fn(arg);
        return ESP_OK;
    }
    if (s_work_queue == NULL || s_worker_task == NULL) {
        ESP_LOGE(TAG, "Deferred work requested before the framework started (or after it failed)");
        return ESP_ERR_INVALID_STATE;
    }

    webrtc_stream_work_t *work = (webrtc_stream_work_t *)calloc(1, sizeof(webrtc_stream_work_t));
    if (work == NULL) {
        return ESP_ERR_NO_MEM;
    }
    work->done = xSemaphoreCreateBinary();
    if (work->done == NULL) {
        free(work);
        return ESP_ERR_NO_MEM;
    }
    work->fn  = fn;
    work->arg = arg;
    /* One reference for us, one for the worker — set before the send, since the
     * worker may run to completion before xQueueSend() even returns. */
    __atomic_store_n(&work->refcount, 2, __ATOMIC_RELEASE);

    /* ONE deadline for the whole call, not one per wait. Applying timeout_ms to
     * the enqueue and again to the completion wait would let a caller block for
     * 2x what it asked — 60 s of a stalled KVS task for the credential fetch.
     * Signed difference so the arithmetic survives tick-counter wraparound. */
    const TickType_t deadline = xTaskGetTickCount() + pdMS_TO_TICKS(timeout_ms);

    if (xQueueSend(s_work_queue, &work, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) {
        ESP_LOGE(TAG, "Deferred-work queue full");
        webrtc_stream_work_release(work);      /* the worker's reference */
        webrtc_stream_work_release(work);      /* ours */
        return ESP_ERR_NO_MEM;
    }

    /* The worker does not reach its serve loop until bring-up finishes (network
     * wait + SNTP + KVS init/run + post_init), so a request from another task
     * during that window is queued but not dispatched. It still completes, but it
     * can burn the whole budget waiting. Say so rather than blocking silently. */
    if (!s_worker_serving) {
        ESP_LOGW(TAG, "Deferred work queued while bring-up is still running; "
                      "it will not run until the pipeline is up");
    }

    int32_t remaining = (int32_t)(deadline - xTaskGetTickCount());
    if (remaining < 0) {
        remaining = 0;
    }

    esp_err_t err = ESP_OK;
    if (xSemaphoreTake(work->done, (TickType_t)remaining) != pdTRUE) {
        ESP_LOGE(TAG, "Deferred work did not complete within %" PRIu32 " ms", timeout_ms);
        err = ESP_ERR_TIMEOUT;
    }
    webrtc_stream_work_release(work);
    return err;
}

/* ── KVS event logging ───────────────────────────────────────────────── */

/* The last event, for webrtc-status. Written by the KVS event task, read by the
 * console: a torn read prints a garbled line, never a crash (always NUL-ended). */
static char s_last_event[160] = "not started";

const char *zc_webrtc_last_event(void) { return s_last_event; }

static const char *s_identity_source = "not decided yet (bring-up still running)";
static bool s_identity_supplied = false;

const char *zc_webrtc_identity_source(void) { return s_identity_source; }
bool zc_webrtc_identity_supplied(void) { return s_identity_supplied; }

/* Connected viewers, for anything that shows "someone is watching". */
static int s_viewers = 0;

int app_webrtc_viewer_count(void)
{
    return __atomic_load_n(&s_viewers, __ATOMIC_ACQUIRE);
}

static void app_webrtc_event_handler(app_webrtc_event_data_t *event_data, void *user_ctx)
{
    (void)user_ctx;
    if (event_data == NULL) {
        return;
    }

    if (event_data->event_id == APP_WEBRTC_EVENT_PEER_CONNECTED) {
        __atomic_add_fetch(&s_viewers, 1, __ATOMIC_ACQ_REL);
    } else if (event_data->event_id == APP_WEBRTC_EVENT_PEER_DISCONNECTED) {
        /* Floor at zero: a disconnect for a peer that never connected (a failed
         * negotiation) must not hide the next real viewer. */
        int cur = __atomic_load_n(&s_viewers, __ATOMIC_ACQUIRE);
        while (cur > 0 &&
               !__atomic_compare_exchange_n(&s_viewers, &cur, cur - 1, false,
                                            __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        }
    }

    /* The SDK words each event itself (raiseEvent in app_webrtc.c), so log that
     * rather than a table of our own; the id covers any raised without one. */
    const char *peer = event_data->peer_id[0] ? event_data->peer_id : "-";
    snprintf(s_last_event, sizeof(s_last_event), "%.110s (peer %.40s)", event_data->message, peer);
    switch (event_data->event_id) {
        case APP_WEBRTC_EVENT_ERROR:
        case APP_WEBRTC_EVENT_SIGNALING_ERROR:
        case APP_WEBRTC_EVENT_PEER_CONNECTION_FAILED:
            ESP_LOGE(TAG, "[KVS event %d] %s (status 0x%x, peer %s)", (int)event_data->event_id,
                     event_data->message, (unsigned)event_data->status_code, peer);
            break;
        default:
            ESP_LOGI(TAG, "[KVS event %d] %s (peer %s)", (int)event_data->event_id,
                     event_data->message, peer);
            break;
    }

    /* Contributed webrtc_event_cases run after the core's logging, so a
     * block can react to streaming state (report it to a cloud agent, drive an
     * LED) without owning the handler. */
    if (s_hooks && s_hooks->on_event) {
        s_hooks->on_event(event_data);
    }
}

/* ── `webrtc-offer` console command ─────────────────────────────────── */

typedef struct {
    char peer_id[256];
} trigger_offer_work_params_t;

/* Runs on the work queue, not the console task: app_webrtc_trigger_offer()
 * re-enters the signaling stack and must not be called from a console callback. */
static void trigger_offer_work_fn(void *priv_data)
{
    trigger_offer_work_params_t *params = (trigger_offer_work_params_t *)priv_data;
    if (params == NULL) {
        return;
    }

    ESP_LOGI(TAG, "Triggering offer for peer: %s", params->peer_id);
    int result = app_webrtc_trigger_offer(params->peer_id);
    if (result == 0) {
        ESP_LOGI(TAG, "Trigger offer completed successfully");
    } else {
        ESP_LOGE(TAG, "Trigger offer failed with code: %d", result);
    }
    free(params);
}

static int trigger_offer_cli_handler(int argc, char **argv)
{
    if (argc != 2) {
        ESP_LOGE(TAG, "Usage: webrtc-offer <peer_id>");
        return -1;
    }

    const char *peer_id = argv[1];
    /* Reject rather than truncate. strlcpy would silently shorten the id and the
     * offer would then fail against a peer that does not exist — a confusing
     * symptom for a trivially detectable input error. Upstream checks this too. */
    if (strlen(peer_id) >= sizeof(((trigger_offer_work_params_t *)0)->peer_id)) {
        ESP_LOGE(TAG, "Peer id too long (max %u characters)",
                 (unsigned)(sizeof(((trigger_offer_work_params_t *)0)->peer_id) - 1));
        return -1;
    }

    trigger_offer_work_params_t *params =
        (trigger_offer_work_params_t *)malloc(sizeof(trigger_offer_work_params_t));
    if (params == NULL) {
        ESP_LOGE(TAG, "Out of memory");
        return -1;
    }

    strlcpy(params->peer_id, peer_id, sizeof(params->peer_id));

    esp_err_t err = esp_work_queue_add_task(trigger_offer_work_fn, params);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Failed to enqueue trigger offer work: %s", esp_err_to_name(err));
        free(params);
        return -1;
    }
    return 0;
}


/* ── Network bring-up ────────────────────────────────────────────────── */

#if CONFIG_APP_WEBRTC_NETWORK_EXTERNAL
/* Another framework owns the network (e.g. frameworks/rainmaker, whose
 * app_rainmaker_init() calls app_network_init()/app_network_start()). Bringing
 * Wi-Fi up a second time here would double-initialise netif and the driver, so
 * we only WAIT for connectivity.
 *
 * Waiting is not optional: frameworks/rainmaker sets
 * CONFIG_APP_NETWORK_ASYNCHRONOUS_CONNECTION=y, which makes app_network_start()
 * return before the link is up. Proceeding immediately would take SNTP and the
 * first signaling connect into a down network. */
#define WEBRTC_STREAM_GOT_IP_BIT   BIT0

static EventGroupHandle_t s_net_event_group;

static void webrtc_stream_got_ip(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg; (void)base; (void)id; (void)data;
    if (s_net_event_group) {
        xEventGroupSetBits(s_net_event_group, WEBRTC_STREAM_GOT_IP_BIT);
    }
}

static void webrtc_stream_wait_for_network(void)
{
    s_net_event_group = xEventGroupCreate();
    if (!s_net_event_group) {
        ESP_LOGE(TAG, "Out of memory waiting for network; continuing");
        return;
    }
    /* Register BEFORE the already-up check: an IP that arrives between the
     * check and the register would otherwise be missed, and bring-up would
     * wait out the whole timeout on a network that is up. It fails only when
     * there is no default event loop yet — the network owner's init has not
     * run (the validator orders frameworks so a catalog product cannot) — and
     * then no IP event can reach us, so do not wait for one. */
    esp_err_t reg = esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP,
                                               webrtc_stream_got_ip, NULL);
    if (reg != ESP_OK) {
        ESP_LOGE(TAG, "Cannot watch for an IP (%s): the network owner must init "
                      "before webrtc", esp_err_to_name(reg));
    }

    /* Already up? esp_netif_get_ip_info() on the default netif is the cheapest
     * check and avoids waiting out the timeout when we started late. */
    esp_netif_t *netif = esp_netif_get_default_netif();
    esp_netif_ip_info_t ip = {};
    EventBits_t bits = 0;
    if (netif && esp_netif_get_ip_info(netif, &ip) == ESP_OK && ip.ip.addr != 0) {
        ESP_LOGI(TAG, "Network already up (external owner)");
        bits = WEBRTC_STREAM_GOT_IP_BIT;
    } else if (reg == ESP_OK) {
        ESP_LOGI(TAG, "Waiting for the network owner to connect...");
        bits = xEventGroupWaitBits(s_net_event_group, WEBRTC_STREAM_GOT_IP_BIT,
                                   pdFALSE, pdTRUE,
                                   pdMS_TO_TICKS(CONFIG_APP_WEBRTC_NETWORK_WAIT_MS));
    }
    if (reg == ESP_OK) {
        esp_event_handler_unregister(IP_EVENT, IP_EVENT_STA_GOT_IP, webrtc_stream_got_ip);
    }
    vEventGroupDelete(s_net_event_group);
    s_net_event_group = NULL;

    if (bits & WEBRTC_STREAM_GOT_IP_BIT) {
        ESP_LOGI(TAG, "Network up");
    } else {
        /* Not fatal: signaling retries, and on a provisioning-first boot the
         * user may simply not have provisioned yet. */
        ESP_LOGW(TAG, "Timed out waiting for network; continuing anyway");
    }
}
#endif /* CONFIG_APP_WEBRTC_NETWORK_EXTERNAL */

/* Until the clock is set, nothing signs in (zc_webrtc_fetch_iot_credentials()
 * refuses). app_time_sync_and_wait() tries each time server for a few seconds
 * and then stays on the last one it tried. Run before the network was up — after
 * a power cut the router starts slower than the camera — that one may never
 * answer: go round the servers again, once there is an address, until it is set. */
static void webrtc_stream_clock_task(void *arg)
{
    (void)arg;
    while (time(NULL) < 1700000000) {     /* 2023: a real clock, not boot time */
        esp_netif_t *netif = esp_netif_get_default_netif();
        esp_netif_ip_info_t ip = {};
        if (netif && esp_netif_get_ip_info(netif, &ip) == ESP_OK && ip.ip.addr != 0) {
            app_time_sync_and_wait();
        } else {
            vTaskDelay(pdMS_TO_TICKS(2000));
        }
    }
    vTaskDelete(NULL);
}

/* ── Bootstrap task ──────────────────────────────────────────────────── */

static void webrtc_boot(void *arg)
{
    (void)arg;

    /* Published up front, not at the end: hooks that run during bring-up
     * (configure_signaling, post_init) execute on this very task, and the
     * self-call guard in zc_webrtc_run_on_internal_stack() needs to see it. */
    s_worker_task = xTaskGetCurrentTaskHandle();

    /* Say what is missing NOW, not after the network wait and SNTP: on a fresh
     * board nothing else will ever explain why no stream appears. Whether a
     * block supplies credentials instead is known only once its signaling
     * hook has run (below), so this says both. */
    if (!app_webrtc_configured()) {
        ESP_LOGW(TAG, "webrtc: no AWS IoT identity flashed (endpoint, thing, role alias, "
                      "certificate, key: device data). Unless a block of this product "
                      "supplies credentials, flash the device with it");
    }

#if CONFIG_APP_WEBRTC_NETWORK_EXTERNAL
    webrtc_stream_wait_for_network();
#else
    /* This framework owns the network. Blocking: ~15 s for Wi-Fi association, or
     * until provisioned when BLE provisioning is on. A timeout is NOT fatal:
     * association can outlast it and complete in the background, and
     * signaling connects once the link is up. */
    app_wifi_prov_config_t net_cfg = APP_NETWORK_CONFIG_DEFAULT();
    esp_err_t err = app_wifi_prov_init(&net_cfg);
    if (err == ESP_ERR_TIMEOUT) {
        ESP_LOGW(TAG, "Wi-Fi not connected yet; continuing (will connect in background)");
    } else if (err != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi init failed: %s", esp_err_to_name(err));
        /* Nothing will ever call into our hooks now, so do not stay resident —
         * and clear the handle first so a stray request fails fast. */
        s_worker_task = NULL;
        vTaskDelete(NULL);
        return;
    }
#endif

    /* Mounts the `storage` SPIFFS partition (app_common's; nothing here reads a
     * certificate from it any more — the CA is the built-in bundle). */
    app_storage_init();

    /* KVS signs requests with SigV4 — a wrong clock fails the handshake. */
    app_time_sync_and_wait();
    if (time(NULL) < 1700000000 &&
        xTaskCreate(webrtc_stream_clock_task, "webrtc_clock", 4096, NULL, 4, NULL) != pdPASS) {
        ESP_LOGE(TAG, "No memory for the clock task: no stream until the device restarts with its network up");
    }

    /* Register before init so APP_WEBRTC_EVENT_INITIALIZED isn't missed. */
    if (app_webrtc_register_event_callback(app_webrtc_event_handler, NULL) != 0) {
        ESP_LOGE(TAG, "Failed to register KVS event callback");
    }

    /* THE SEAM. The camera belongs to frameworks/vision and this transport is
     * one consumer among several — a detector or a cloud archiver can hold the
     * same camera at the same time, off one encode pass.
     *
     * The cast is the cost of app_vision.h including no media_stream header: it
     * hands back a void *, documented on zc_camera_encoded_if() as the SDK's
     * capture interface with start/stop counted. */
    media_stream_video_capture_t *video_capture =
        (media_stream_video_capture_t *)zc_camera_encoded_if();
#if CONFIG_APP_WEBRTC_AUDIO
    media_stream_audio_capture_t *audio_capture = media_stream_get_audio_capture_if();
    media_stream_audio_player_t *audio_player = media_stream_get_audio_player_if();
#else
    /* Video only: never ask media_stream for the audio interfaces, so the
     * microphone and the codec are not opened and the offer has no audio. */
    media_stream_audio_capture_t *audio_capture = NULL;
    media_stream_audio_player_t *audio_player = NULL;
    ESP_LOGI(TAG, "video-only stream (CONFIG_APP_WEBRTC_AUDIO=n): no audio track is offered");
#endif
    media_stream_video_player_t *video_player = media_stream_get_video_player_if();

#ifndef CONFIG_MEDIA_STREAM_ENABLE_VIDEO_PLAYER
    /* Receive path is opt-in; when off, media_stream returns a logging stub.
     * Don't wire it in — received video is simply dropped. */
    video_player = NULL;
#endif

    if (video_capture == NULL) {
        /* media_stream offers no capture interface on this target. Audio and
         * data channels still work, so this is a warning and not a failure — but
         * it is the line to read first when a viewer connects and sees no
         * picture. */
        ESP_LOGW(TAG, "No camera with an encoder — streaming audio/data only. "
                      "Does this product compose device_types/camera?");
    }
#if CONFIG_APP_WEBRTC_AUDIO
    if (audio_capture == NULL) {
        ESP_LOGW(TAG, "Audio capture unavailable — continuing without it");
    }
#endif

    /* Every field of kvs_signaling_config_t is a non-const `char *`, so back
     * them with writable static arrays rather than string literals: ISO C++
     * forbids the literal-to-char* conversion (-Wwrite-strings), and static
     * storage also guarantees the strings outlive this task. Filled from the
     * flashed identity — see below. */
    static char s_channel_name[sizeof(g_zc_webrtc_channel)];
    static char s_aws_region[sizeof(g_zc_webrtc_region)];

    /* MUST be static: app_webrtc_init() copies the config struct but keeps this
     * pointer, so a stack local would dangle once this task exits. */
    static kvs_signaling_config_t kvs_signaling_cfg = {};

    /* The device signs in with its flashed AWS IoT certificate: the callback
     * exchanges it for short-lived credentials through the role alias, and KVS
     * re-invokes it on expiry. No CA path — esp-tls uses the built-in
     * certificate bundle, which carries Amazon's roots. */
    kvs_signaling_cfg.pChannelName = s_channel_name;
    kvs_signaling_cfg.awsRegion = s_aws_region;
    kvs_signaling_cfg.useIotCredentials = false;
    kvs_signaling_cfg.fetch_credentials_cb = zc_webrtc_fetch_iot_credentials;
    kvs_signaling_cfg.fetch_credentials_user_data = 0;
    kvs_signaling_cfg.caCertPath = NULL;

    /* Contributed webrtc_signaling_cfg slots run last and override the
     * defaults above. This is the seam a cloud agent plugs into: setting
     * `fetch_credentials_cb` supersedes the flashed identity outright. Anything
     * stored must have static lifetime — app_webrtc_init() retains the pointer. */
    if (s_hooks && s_hooks->configure_signaling) {
        s_hooks->configure_signaling(&kvs_signaling_cfg);
    }

    /* Replaced by a block's webrtc_signaling_cfg? Then that block's
     * credentials sign in. Still ours? Then the flashed identity signs
     * in — and without one there is nothing to stream with until the device is
     * reflashed, so bring-up ends here (Wi-Fi stays up for the console). */
    if (kvs_signaling_cfg.fetch_credentials_cb != zc_webrtc_fetch_iot_credentials) {
        s_identity_supplied = true;
        s_identity_source = "supplied by a block of this product";
        ESP_LOGI(TAG, "webrtc: credentials come from a block of this product, not the flashed identity");
    } else {
        s_identity_source = "the device's flashed AWS IoT certificate";
        if (!app_webrtc_configured()) {
            ESP_LOGW(TAG, "webrtc: no AWS identity flashed — not streaming; reflash with the device data");
            s_identity_source = "none flashed";
            s_worker_task = NULL;
            vTaskDelete(NULL);
            return;
        }
    }
    if (kvs_signaling_cfg.pChannelName == s_channel_name) {
        zc_webrtc_effective_channel(s_channel_name, sizeof(s_channel_name));
    }
    if (kvs_signaling_cfg.awsRegion == s_aws_region) {
        zc_webrtc_effective_region(s_aws_region, sizeof(s_aws_region));
    }

    /* Peer-connection config, including the capture geometry below.
     *
     * CAREFUL: kvs_webrtc.c copies trickle_ice and use_turn straight out of this
     * struct whenever it is non-NULL, replacing the defaults it set moments
     * earlier. Leaving them zero here would silently disable trickle ICE and
     * TURN and cripple NAT traversal — so set them explicitly. ice_servers stays
     * NULL on purpose: those arrive later from signaling. */
    static kvs_peer_connection_config_t kvs_pc_cfg = {};
    kvs_pc_cfg.trickle_ice = true;
    kvs_pc_cfg.use_turn = true;

    /* Geometry comes from the CAMERA — params on device_types/camera, never
     * Kconfig on this framework (a framework has no instance cfg to hold them).
     *
     * WHAT THESE THREE FIELDS ARE: the CAPTURE REQUEST. kvs_media passes them to
     * video_capture->init() when a session starts the camera; nothing puts them
     * in the SDP (kvs_webrtc picks the H.264 level from the running capture
     * itself). So the right value is the product's requested profile — unless
     * capture is ALREADY running
     * (a detector made vision start it at boot), in which case join it at the
     * geometry it runs at, so the SDK's refcounted capture sees one request and
     * not two that disagree.
     *
     * zc_camera_get_active_resolution() answers only while capture runs, which
     * is what makes that test sound: before capture the SDK answers with its own
     * default (1920x1080), and reading that would make every
     * streaming-only product ask for it whatever device_types/camera said. */
    {
        uint16_t w = 0, h = 0;
        uint8_t  f = 0;
        if (zc_camera_get_active_resolution(&w, &h, &f) == ESP_OK && w && h) {
            kvs_pc_cfg.video_width  = w;
            kvs_pc_cfg.video_height = h;
            kvs_pc_cfg.video_fps    = f ? f : 30;
            ESP_LOGI(TAG, "joining running capture at %ux%u@%u",
                     (unsigned)w, (unsigned)h, (unsigned)kvs_pc_cfg.video_fps);
        } else {
            zc_camera_profile_t profile = {};
            zc_camera_get_profile(&profile);
            kvs_pc_cfg.video_width  = profile.width;
            kvs_pc_cfg.video_height = profile.height;
            kvs_pc_cfg.video_fps    = profile.fps;
            ESP_LOGI(TAG, "capture request %ux%u@%u (the camera starts with the first session)",
                     (unsigned)profile.width, (unsigned)profile.height,
                     (unsigned)profile.fps);
        }
    }

    /* Static, unlike upstream's stack local. app_webrtc_init() does memcpy this
     * struct, so strictly it need not outlive the call — but a contributed
     * configure_pipeline hook below gets a pointer to it, and a hook that stashes
     * that pointer would be holding dead stack the moment this task moves on.
     * Static storage makes that safe, and takes ~100 bytes off an 8 KB stack. */
    static app_webrtc_config_t app_webrtc_config = APP_WEBRTC_CONFIG_DEFAULT();
    app_webrtc_config.signaling_client_if = kvs_signaling_client_if_get();
    app_webrtc_config.signaling_cfg = &kvs_signaling_cfg;
    /* The peer connection is the real one: this chip owns media and the WebRTC
     * session. */
    app_webrtc_config.peer_connection_if = kvs_peer_connection_if_get();
    app_webrtc_config.implementation_config = &kvs_pc_cfg;
    app_webrtc_config.video_capture = video_capture;
    app_webrtc_config.audio_capture = audio_capture;
    app_webrtc_config.video_player = video_player;
    app_webrtc_config.audio_player = audio_player;

    /* Contributed webrtc_pipeline_cfg slots run last and may substitute
     * any interface above — a file-backed capture, a different player. The defaults are the full local
     * pipeline, so a product that contributes nothing behaves as before. */
    if (s_hooks && s_hooks->configure_pipeline) {
        s_hooks->configure_pipeline(&app_webrtc_config);
    }

    /* Log the EFFECTIVE config, not the Kconfig macros: configure_signaling ran
     * above and may have replaced both. With device_types/camera the macros hold
     * the unused placeholder channel while the real one is "esp-v1-<node_id>" —
     * printing them would misdirect exactly the bring-up this needs to explain. */
    ESP_LOGI(TAG, "Initializing KVS WebRTC (channel '%s', region '%s', %dx%d@%d)",
             kvs_signaling_cfg.pChannelName ? kvs_signaling_cfg.pChannelName : "(unset)",
             kvs_signaling_cfg.awsRegion ? kvs_signaling_cfg.awsRegion : "(unset)",
             (unsigned)kvs_pc_cfg.video_width,
             (unsigned)kvs_pc_cfg.video_height,
             (unsigned)kvs_pc_cfg.video_fps);

    WEBRTC_STATUS status = app_webrtc_init(&app_webrtc_config);
    if (status != WEBRTC_STATUS_SUCCESS) {
        ESP_LOGE(TAG, "app_webrtc_init failed: 0x%08" PRIx32, (uint32_t)status);
        s_worker_task = NULL;
        vTaskDelete(NULL);
        return;
    }

    app_webrtc_enable_media_reception(true);


    /* Spawns its own "webrtc_run" task and returns (its header comment claiming
     * otherwise is stale), so bring-up is done here. */
    status = app_webrtc_run();
    if (status != WEBRTC_STATUS_SUCCESS) {
        ESP_LOGE(TAG, "app_webrtc_run failed: 0x%08" PRIx32, (uint32_t)status);
        app_webrtc_terminate();
        s_worker_task = NULL;
        vTaskDelete(NULL);
        return;
    }

    ESP_LOGI(TAG, "WebRTC camera running — awaiting a viewer");
    if (s_hooks && s_hooks->post_init) {
        s_hooks->post_init();
    }

    /* Does not return, and deliberately no vTaskDelete(). The KVS tasks that
     * call our hooks all have PSRAM stacks and so cannot touch flash; this task
     * is the internal-RAM stack they borrow, for its 8 KB. */
    webrtc_stream_serve_deferred_work();
}

/* ── Public API ──────────────────────────────────────────────────────── */

esp_err_t webrtc_stream_core_start(const webrtc_stream_hooks_t *hooks)
{
    s_hooks = hooks;

    /* The flashed identity and the console commands, before anything can ask
     * for either. */
    zc_webrtc_config_init();
    zc_webrtc_console_register();

    const esp_console_cmd_t trigger_offer_cmd = {
        .command = "webrtc-offer",
        .help = "Send a WebRTC offer to a peer. Usage: webrtc-offer <peer_id>",
        .hint = "<peer_id>",
        .func = &trigger_offer_cli_handler,
    };
    esp_err_t err = app_console_register_cmd(&trigger_offer_cmd);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "Failed to register webrtc-offer: %s", esp_err_to_name(err));
    }

#if !CONFIG_APP_WEBRTC_NETWORK_EXTERNAL
    /* This framework owns the network, and Wi-Fi comes up later in the boot
     * task. The stack and the default event loop exist from HERE, so a
     * framework that rides this network (webui, which inits after this one)
     * can register handlers and start servers on it at once. */
    ESP_ERROR_CHECK(esp_netif_init());
    esp_err_t loop_err = esp_event_loop_create_default();
    if (loop_err != ESP_OK && loop_err != ESP_ERR_INVALID_STATE) {
        ESP_LOGE(TAG, "Failed to create the default event loop: %s", esp_err_to_name(loop_err));
        return loop_err;
    }
#endif

    /* Before the task, so a request arriving while bring-up is still running is
     * queued rather than rejected. */
    s_work_queue = xQueueCreate(WEBRTC_STREAM_WORK_QUEUE_LEN, sizeof(webrtc_stream_work_t *));
    if (s_work_queue == NULL) {
        ESP_LOGE(TAG, "Failed to create the deferred-work queue");
        return ESP_ERR_NO_MEM;
    }

    /* Hand off to a task: this function runs on the main task between
     * app_driver_init() and app_logic_init() and must not block, but the
     * Wi-Fi wait and SNTP sync do. The task then stays resident as the
     * internal-RAM worker — see the deferred-work section above. */
    if (xTaskCreate(webrtc_boot, "webrtc_boot", WEBRTC_STREAM_BOOT_STACK,
                    NULL, WEBRTC_STREAM_BOOT_PRIO, NULL) != pdPASS) {
        ESP_LOGE(TAG, "Failed to create webrtc_boot task");
        return ESP_ERR_NO_MEM;
    }

    ESP_LOGI(TAG, "WebRTC camera bootstrap started");
    return ESP_OK;
}
