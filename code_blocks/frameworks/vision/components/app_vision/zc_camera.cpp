/**
 * ESP ZeroCode AI - Vision Framework — the camera
 *
 * HAND-WRITTEN, never generated. Its companion app_vision.cpp IS generated
 * (genAppVisionCpp in engine/src/frameworks/vision.ts) and hosts the `vision_*` slot
 * contributions; this file is the one camera behind the zc_camera_* API in
 * app_vision.h.
 *
 * ── ONE CAMERA, EVERY CONSUMER A SINK ───────────────────────────────────
 * The camera is media_stream's capture pump, and there is exactly one:
 *
 *   video_pump_task ──► raw-frame bus (video_raw_sink)
 *                        ├─ "h264-enc"  the SDK's own encoder sink ──► encoded bus
 *                        │                                  (video_sink)
 *                        │                                  └─ "webrtc"
 *                        └─ detectors, previews, inference   (zc_camera_raw_sink_*)
 *
 * So there is no backend layer and no sink table here: a raw consumer IS a
 * video_raw_sink, and a streaming transport gets the encoded interface and
 * registers its own encoded sink inside the SDK. This file adds only what the
 * SDK does not decide for us:
 *
 *   WHEN the camera starts. The SDK switches its encoder off while no encoded
 *   sink is enabled, but a running camera still captures and converts. Starting
 *   at boot with no consumer would spend that for nothing, so the camera starts
 *   when a RAW consumer exists (a detector has no session to wait for, and a
 *   raw route starts it when the route wants frames), and otherwise when a
 *   transport opens a session.
 *
 *   WHETHER it is running. video_capture_get_active_resolution() answers BEFORE
 *   capture starts with the resolution it expects to ask for (the SDK picks its
 *   SDP H.264 level from it) — until the first init has set a desired size,
 *   its own default. A transport that read that at boot and fed
 *   it back as its capture request asked for that default on every
 *   streaming-only product. Consumers therefore get a capture interface whose start/stop move
 *   a counter, and "active resolution" answers only while it is non-zero.
 *
 *   The zc_camera vocabulary. Consumers name a fourcc and a size; the defaults,
 *   the stride and the "the converter cannot produce that" answer live here once
 *   instead of in every detector.
 *
 * ── ORDERING ─────────────────────────────────────────────────────────────
 * The generated app_vision_init() runs: the profile (vision_camera_cfg), then
 * consumers (vision_node_init), then zc_camera_start_if_consumers(). A sink
 * registered before the pump starts receives the first frame, and the SDK lets
 * a sink register before capture is even initialised. A sink opened after that
 * point (a preview at run time) starts the camera for itself.
 */

#include "app_vision.h"

#include <inttypes.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <esp_heap_caps.h>

#include "media_stream.h"
#include "video_capture.h"
#include "video_raw_sink.h"
#if CONFIG_APP_VISION_CAMERA_BUS_FROM_BOARD
#include "esp_board_periph.h"
#endif

static const char *TAG = "zc_camera";

/* The requested profile. Defaults are what the KVS SDK itself defaults to
 * (1280x720@30, 500 kbps), so a product that sets nothing behaves as the SDK
 * does and a second consumer joining its refcounted capture agrees with the
 * first rather than logging a profile mismatch. */
static zc_camera_profile_t s_profile = {
    /* .width */ 1280,
    /* .height */ 720,
    /* .fps */ 30,
    /* .bitrate_kbps */ 500,
};

/* Guards the check-then-act steps below; never held across an SDK call. */
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static bool s_started  = false;
/* The last start's error, so a retried failure is logged once. */
static esp_err_t s_start_err = ESP_OK;
static bool s_starting = false;
/* Set once zc_camera_start_if_consumers() has run: from then on a newly opened
 * raw sink starts the camera itself instead of waiting for that decision. */
static bool s_start_decided = false;
static int  s_raw_sinks = 0;

/* ── The camera-buffer budget ───────────────────────────────────────────────
 * media_stream lends COUNT - RESERVE camera buffers to raw sinks, first come
 * first served. The H.264 encoder is one of those sinks, claims 2, and only
 * registers when capture starts — AFTER the detectors' vision_node_init slots
 * have opened theirs. Left to the bus, a detector that fits takes the encoder's
 * share and the camera then fails to start at all: no stream. So a raw sink is
 * refused here when it would leave the encoder short, and the camera keeps
 * working without it. */
#ifndef CONFIG_MEDIA_STREAM_CAM_BUFFER_COUNT
#define CONFIG_MEDIA_STREAM_CAM_BUFFER_COUNT 4
#endif
#ifndef CONFIG_MEDIA_STREAM_CAM_BUFFER_RESERVE
#define CONFIG_MEDIA_STREAM_CAM_BUFFER_RESERVE 2
#endif
#define ZC_LOAN_CAP      (CONFIG_MEDIA_STREAM_CAM_BUFFER_COUNT - CONFIG_MEDIA_STREAM_CAM_BUFFER_RESERVE)
#define ZC_ENCODER_CLAIM 2
/* queue_depth 0 below: one frame at a time, a claim of 1. */
#define ZC_SINK_CLAIM    1
static int s_raw_claims = 0;

/* ── The capture interface consumers get: the SDK's, with start/stop counted ── */

static const media_stream_video_capture_t *s_sdk_vc;
static media_stream_video_capture_t        s_vc;
static bool                                s_vc_ready;
static int                                 s_running;   /* __atomic_* */
static video_capture_handle_t              s_handle;

static esp_err_t counted_start(video_capture_handle_t handle)
{
    esp_err_t err = s_sdk_vc->start(handle);
    if (err == ESP_OK) {
        __atomic_add_fetch(&s_running, 1, __ATOMIC_ACQ_REL);
    }
    return err;
}

static esp_err_t counted_stop(video_capture_handle_t handle)
{
    esp_err_t err = s_sdk_vc->stop(handle);
    if (err == ESP_OK) {
        /* Floor at zero: a stop with no matching start (a consumer's error path)
         * must not make a later real start read as "not running". */
        int cur = __atomic_load_n(&s_running, __ATOMIC_ACQUIRE);
        while (cur > 0 &&
               !__atomic_compare_exchange_n(&s_running, &cur, cur - 1, false,
                                            __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        }
    }
    return err;
}

/* On a board whose camera comes up from the board definition, its sensor-control
 * bus is the board manager's: hand that bus to media_stream before the camera
 * starts, so a codec, touch panel or IO expander on the same wires keeps working
 * with one master. Without it media_stream opens the bus itself. */
static void share_board_bus(void)
{
#if CONFIG_APP_VISION_CAMERA_BUS_FROM_BOARD
    /* Once, and every caller returns only after it is done: route tasks open
     * at boot together, and one that went on to start the camera while another
     * was still handing the bus over would leave media_stream opening its own
     * master on the same wires. 0 = not yet, 1 = in progress, 2 = done. */
    static int s_share_state = 0;
    int expected = 0;
    if (!__atomic_compare_exchange_n(&s_share_state, &expected, 1, false,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        while (__atomic_load_n(&s_share_state, __ATOMIC_ACQUIRE) != 2) {
            vTaskDelay(1);
        }
        return;
    }
    void *bus = NULL;
    esp_err_t err = esp_board_periph_ref_handle(CONFIG_APP_VISION_CAMERA_BOARD_BUS, &bus);
    if (err == ESP_OK) {
        err = media_stream_set_sccb_i2c_bus(bus);
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "camera bus '%s' not shared with the board (%s); the camera opens its own",
                 CONFIG_APP_VISION_CAMERA_BOARD_BUS, esp_err_to_name(err));
    }
    __atomic_store_n(&s_share_state, 2, __ATOMIC_RELEASE);
#endif
}

/* The counted table, built on first use. Every op forwards to the SDK's own
 * except the two that say "running". The SDK pairs them exactly (start -> stop
 * -> deinit, refcounted inside), so the counter is the truth whoever starts it. */
static const media_stream_video_capture_t *capture_if(void)
{
    portENTER_CRITICAL(&s_lock);
    const bool ready = s_vc_ready;
    portEXIT_CRITICAL(&s_lock);
    if (ready) {
        return s_sdk_vc ? &s_vc : NULL;
    }
    share_board_bus();
    const media_stream_video_capture_t *sdk = media_stream_get_video_capture_if();
    portENTER_CRITICAL(&s_lock);
    if (!s_vc_ready) {
        s_sdk_vc = sdk;
        if (sdk != NULL) {
            s_vc = *sdk;
            if (sdk->start) { s_vc.start = counted_start; }
            if (sdk->stop)  { s_vc.stop  = counted_stop; }
        }
        s_vc_ready = true;
    }
    portEXIT_CRITICAL(&s_lock);
    return s_sdk_vc ? &s_vc : NULL;
}

/* ── Lifecycle ───────────────────────────────────────────────────────────── */

/* The capture request every start makes: the profile, H.264. */
static video_capture_config_t profile_cfg(void)
{
    video_capture_config_t cfg = {};
    cfg.codec             = VIDEO_CODEC_H264;
    cfg.resolution.width  = s_profile.width;
    cfg.resolution.height = s_profile.height;
    cfg.resolution.fps    = s_profile.fps;
    cfg.quality           = 80;
    cfg.bitrate           = s_profile.bitrate_kbps;
    return cfg;
}

esp_err_t zc_camera_ensure_started(void)
{
    /* Check-then-act under the lock, the start itself outside it — it
     * initialises a sensor and must not run with interrupts masked. A caller
     * that finds a start in progress returns ESP_OK: its frames arrive when that
     * start completes, and acquire() is already paced for the wait. */
    portENTER_CRITICAL(&s_lock);
    const bool skip = s_started || s_starting;
    s_starting = !skip;
    portEXIT_CRITICAL(&s_lock);
    if (skip) {
        return ESP_OK;
    }

    const media_stream_video_capture_t *vc = capture_if();
    esp_err_t err = ESP_ERR_NOT_SUPPORTED;
    if (vc != NULL && vc->init != NULL && vc->start != NULL) {
        video_capture_config_t cfg = profile_cfg();
        err = vc->init(&cfg, &s_handle);
        if (err == ESP_OK) {
            err = vc->start(s_handle);
            if (err != ESP_OK && vc->deinit != NULL) {
                /* init took a reference on the SDK's refcounted capture. Drop
                 * it, or the next attempt (a late raw sink) inits on top. */
                (void)vc->deinit(s_handle);
                s_handle = NULL;
            }
        }
    }

    portENTER_CRITICAL(&s_lock);
    s_starting = false;
    s_started  = (err == ESP_OK);
    portEXIT_CRITICAL(&s_lock);

    if (err != ESP_OK) {
        /* Callers retry (a route every second): said once per error. */
        if (err != s_start_err) {
            ESP_LOGE(TAG, "camera failed to start: %s", esp_err_to_name(err));
        }
        s_start_err = err;
        return err;
    }
    s_start_err = ESP_OK;

    uint16_t w = 0, h = 0;
    uint8_t  f = 0;
    if (zc_camera_get_active_resolution(&w, &h, &f) == ESP_OK) {
        /* Both numbers, always: a sensor without the requested mode compiled in
         * falls back down a fixed list, so printing only the request would
         * misdescribe exactly the product that needs a look. */
        if (w != s_profile.width || h != s_profile.height) {
            /* Every raw consumer converts from the CAPTURE size, so a fallback
             * to a bigger mode costs memory and conversion time all day. */
            ESP_LOGW(TAG, "camera running at %ux%u@%u, not the requested %ux%u@%u: the sensor "
                          "has no %ux%u mode compiled in. Enable it in the product's "
                          "extra_sdkconfig (CONFIG_CAMERA_<SENSOR>_..._%uX%u_...), or ask for "
                          "a mode the board's sensor has.",
                     (unsigned)w, (unsigned)h, (unsigned)f,
                     (unsigned)s_profile.width, (unsigned)s_profile.height, (unsigned)s_profile.fps,
                     (unsigned)s_profile.width, (unsigned)s_profile.height,
                     (unsigned)s_profile.width, (unsigned)s_profile.height);
        } else {
            ESP_LOGI(TAG, "camera running at %ux%u@%u", (unsigned)w, (unsigned)h, (unsigned)f);
        }
    }
    return ESP_OK;
}

esp_err_t zc_camera_start_if_consumers(void)
{
    portENTER_CRITICAL(&s_lock);
    s_start_decided = true;
    const int sinks = s_raw_sinks;
    portEXIT_CRITICAL(&s_lock);

    if (sinks == 0) {
        ESP_LOGI(TAG, "no raw consumer yet — a frame route or a transport starts the camera");
        return ESP_OK;
    }
    return zc_camera_ensure_started();
}

/* ── Profile ─────────────────────────────────────────────────────────────── */

esp_err_t zc_camera_set_profile(const zc_camera_profile_t *profile)
{
    if (profile == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (s_started) {
        /* The SDK's capture is refcounted and FIRST-WRITER-WINS: a later
         * caller's geometry is discarded with a warning. Changing the request
         * now would not change the stream, so say so instead of pretending. */
        ESP_LOGW(TAG, "camera already started — profile change ignored");
        return ESP_ERR_INVALID_STATE;
    }
    /* A request, not a promise: a sensor that cannot be scaled (a DVP sensor on
     * the ESP32-S3) runs at the mode its board selects, whatever is asked, and
     * the start logs the size it actually runs at. */
    s_profile = *profile;
    ESP_LOGI(TAG, "camera profile requested: %ux%u@%u, %" PRIu32 " kbps",
             (unsigned)s_profile.width, (unsigned)s_profile.height,
             (unsigned)s_profile.fps, s_profile.bitrate_kbps);
    return ESP_OK;
}

void zc_camera_get_profile(zc_camera_profile_t *out)
{
    if (out != NULL) {
        *out = s_profile;
    }
}

/* ── Encoded consumers ───────────────────────────────────────────────────── */

void *zc_camera_encoded_if(void)
{
    const media_stream_video_capture_t *vc = capture_if();
    if (vc == NULL) {
        ESP_LOGW(TAG, "media_stream has no video capture interface on this target");
    }
    return (void *)vc;
}

esp_err_t zc_camera_get_active_resolution(uint16_t *width, uint16_t *height, uint8_t *fps)
{
    /* Only while capture runs — see the header of this file for why the SDK's
     * pre-start answer must not leak out as "active". */
    if (__atomic_load_n(&s_running, __ATOMIC_ACQUIRE) <= 0) {
        return ESP_ERR_INVALID_STATE;
    }
    video_resolution_t res = {};
    esp_err_t          err = video_capture_get_active_resolution(&res);
    if (err != ESP_OK) {
        return err;
    }
    if (width)  { *width  = res.width; }
    if (height) { *height = res.height; }
    if (fps)    { *fps    = res.fps; }
    return ESP_OK;
}

/* ── Raw consumers: each one IS a video_raw_sink ─────────────────────────── */

/* Bytes per pixel of a PACKED format, 0 for anything planar or semi-packed.
 * The SDK's descriptor carries no stride because every buffer it hands out is
 * packed, so the stride the contract promises is derived here rather than left
 * for each detector to guess. */
static uint32_t packed_bpp(uint32_t fourcc)
{
    switch (fourcc) {
    case ZC_CAMERA_FOURCC_GREY:   return 1;
    case ZC_CAMERA_FOURCC_RGB565: return 2;
    case ZC_CAMERA_FOURCC_YUYV:   return 2;
    case ZC_CAMERA_FOURCC_RGB24:  return 3;
    default:                      return 0;
    }
}

static video_raw_sink_handle_t sdk_sink(zc_camera_raw_sink_handle_t sink)
{
    return reinterpret_cast<video_raw_sink_handle_t>(sink);
}

/* `start_late`: a sink opened after the start decision starts the camera for
 * itself. A frame route passes false: it starts the camera when the route
 * wants frames (frames_set_active), so a disarmed detector leaves it off. */
static esp_err_t raw_sink_open(const zc_camera_raw_req_t *req,
                               zc_camera_raw_sink_handle_t *out, bool start_late)
{
    if (req == NULL || out == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    *out = NULL;

    video_raw_sink_config_t cfg = {};
    cfg.name = req->name ? req->name : "zc";

    /* CONVERTED whenever the consumer named a format or a size — the case worth
     * optimising for, and the counter-intuitive one: the converter writes a small
     * private frame and the camera buffer goes STRAIGHT back to the driver, so a
     * sink claims camera buffers only until its conversion ends. 1280x720 to
     * 160x120 RGB565 moves ~38 KB instead of pinning 1.32 MiB, and centre-crops
     * to the destination aspect ratio in the same pass.
     *
     * PASSTHROUGH only when the consumer asked for neither: the native frame,
     * zero copy, pinning a camera buffer while it works. */
    const bool want_convert = (req->want_fourcc != 0) ||
                              (req->want_width != 0) || (req->want_height != 0);
    cfg.mode = want_convert ? VIDEO_RAW_MODE_CONVERTED : VIDEO_RAW_MODE_PASSTHROUGH;

    if (want_convert) {
        /* The bus refuses a CONVERTED sink unless all three are set, while this
         * contract lets a consumer leave any of them 0: size from the requested
         * profile, format RGB565 — the one every converter output supports. */
        cfg.want_fourcc = req->want_fourcc ? req->want_fourcc : ZC_CAMERA_FOURCC_RGB565;
        /* A size left at 0 is the camera's own: what it runs at once running,
         * else what was asked of it. */
        uint16_t cam_w = s_profile.width, cam_h = s_profile.height;
        uint8_t cam_fps = 0;
        (void)zc_camera_get_active_resolution(&cam_w, &cam_h, &cam_fps);
        cfg.want_width  = req->want_width  ? req->want_width  : cam_w;
        cfg.want_height = req->want_height ? req->want_height : cam_h;

        /* The converter outputs packed RGB only. The bus refuses anything else
         * too; saying it here names the format and the fix in one line. */
        if (cfg.want_fourcc != ZC_CAMERA_FOURCC_RGB565 &&
            cfg.want_fourcc != ZC_CAMERA_FOURCC_RGB24) {
            ESP_LOGE(TAG, "raw sink '%s': cannot convert to '%.4s' — the converter outputs "
                          "RGB565 or RGB24 only; ask for RGB565 and derive luma",
                     cfg.name, (const char *)&cfg.want_fourcc);
            return ESP_ERR_NOT_SUPPORTED;
        }
    }

    /* PULL mode: the consumer drives acquire/release from its own task. Every raw
     * consumer here already owns a task sized for its work, and a push callback
     * would only make it copy the frame into a queue of its own. */
    cfg.on_frame = NULL;
    /* No staging: one frame at a time, a claim of ONE camera buffer. A queued
     * frame would double every sink's claim on a pool of four to six, and buys
     * nothing a detector or a preview needs — they want the present frame, and a
     * converted sink hands the buffer back as soon as the conversion ends. */
    cfg.queue_depth = ZC_SINK_CLAIM - 1;
    /* Latest-frame-wins: detection, occupancy and inference analyse the present. */
    cfg.overflow  = VIDEO_RAW_OVERFLOW_DROP_OLD;
    cfg.fps_limit = req->fps_limit;

    /* Reserve the encoder's share before the bus sees this sink. Counted with
     * the sink, so two opens racing cannot both take the last buffer. */
    portENTER_CRITICAL(&s_lock);
    const int claimed   = s_raw_claims;
    const bool fits     = claimed + ZC_SINK_CLAIM <= ZC_LOAN_CAP - ZC_ENCODER_CLAIM;
    if (fits) {
        s_raw_claims += ZC_SINK_CLAIM;
    }
    portEXIT_CRITICAL(&s_lock);
    if (!fits) {
        const int need = CONFIG_MEDIA_STREAM_CAM_BUFFER_RESERVE + ZC_ENCODER_CLAIM +
                         claimed + ZC_SINK_CLAIM;
        ESP_LOGE(TAG, "raw sink '%s' refused: the camera has %d buffer(s) for raw consumers "
                      "after the encoder's %d, and %d are taken — the camera keeps running "
                      "without it. Set CONFIG_MEDIA_STREAM_CAM_BUFFER_COUNT=%d (max 8) in "
                      "the product's extra_sdkconfig to admit it.",
                 cfg.name, ZC_LOAN_CAP - ZC_ENCODER_CLAIM, ZC_ENCODER_CLAIM, claimed, need);
        return ESP_ERR_NO_MEM;
    }

    video_raw_sink_handle_t sink = NULL;
    esp_err_t err = video_raw_sink_register(&cfg, &sink);
    if (err != ESP_OK) {
        portENTER_CRITICAL(&s_lock);
        s_raw_claims -= ZC_SINK_CLAIM;
        portEXIT_CRITICAL(&s_lock);
        ESP_LOGE(TAG, "raw sink '%s' refused: %s", cfg.name, esp_err_to_name(err));
        return err;
    }
    err = video_raw_sink_set_enabled(sink, true);
    if (err != ESP_OK) {
        video_raw_sink_unregister(sink);
        portENTER_CRITICAL(&s_lock);
        s_raw_claims -= ZC_SINK_CLAIM;
        portEXIT_CRITICAL(&s_lock);
        return err;
    }
    *out = reinterpret_cast<zc_camera_raw_sink_handle_t>(sink);

    portENTER_CRITICAL(&s_lock);
    s_raw_sinks++;
    const bool decided = s_start_decided;
    portEXIT_CRITICAL(&s_lock);

    ESP_LOGI(TAG, "raw sink '%s' open (%ux%u fourcc %08" PRIx32 " fps_limit %u)",
             cfg.name, (unsigned)cfg.want_width, (unsigned)cfg.want_height,
             cfg.want_fourcc, (unsigned)cfg.fps_limit);

    /* Opened after the start decision (a preview at run time): start
     * the camera for it, or it only gets frames while some viewer holds the
     * camera. A start failure is logged by ensure_started(); the sink stays valid
     * and acquire() keeps timing out, which is what "no frames yet" looks like. */
    if (decided && start_late) {
        (void)zc_camera_ensure_started();
    }
    return ESP_OK;
}

esp_err_t zc_camera_raw_sink_open(const zc_camera_raw_req_t *req,
                                  zc_camera_raw_sink_handle_t *out)
{
    return raw_sink_open(req, out, true);
}

esp_err_t zc_camera_raw_sink_close(zc_camera_raw_sink_handle_t sink)
{
    if (sink == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    esp_err_t err = video_raw_sink_unregister(reinterpret_cast<video_raw_sink_handle_t>(sink));
    if (err != ESP_OK) {
        return err;   /* still on the bus: its buffers stay counted */
    }
    portENTER_CRITICAL(&s_lock);
    s_raw_claims -= ZC_SINK_CLAIM;
    s_raw_sinks--;
    portEXIT_CRITICAL(&s_lock);
    return ESP_OK;
}

esp_err_t zc_camera_raw_sink_acquire(zc_camera_raw_sink_handle_t sink,
                                     zc_camera_frame_t *frame, uint32_t timeout_ms)
{
    if (sink == NULL || frame == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    /* Blocks up to timeout_ms whether or not the camera has started yet, so a
     * plain acquire loop never spins. */
    video_raw_frame_t f   = {};
    esp_err_t         err = video_raw_sink_acquire(sdk_sink(sink), &f, timeout_ms);
    if (err != ESP_OK) {
        return err;
    }
    *frame = {};
    frame->data         = f.buffer;
    frame->len          = f.len;
    frame->width        = f.width;
    frame->height       = f.height;
    frame->stride       = (uint32_t)f.width * packed_bpp(f.fourcc);
    frame->fourcc       = f.fourcc;
    frame->timestamp_us = f.timestamp_us;
    frame->seq          = f.seq;
    /* Carried verbatim so release() can rebuild the descriptor exactly: the bus
     * refuses a mutated or stale one rather than corrupting its pool. */
    frame->_slot        = f.slot;
    frame->_generation  = f.generation;
    frame->_owned       = f.owned;
    return ESP_OK;
}

esp_err_t zc_camera_raw_sink_release(zc_camera_raw_sink_handle_t sink,
                                     const zc_camera_frame_t *frame)
{
    if (sink == NULL || frame == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    video_raw_frame_t f = {};
    f.buffer       = (uint8_t *)frame->data;
    f.len          = frame->len;
    f.width        = frame->width;
    f.height       = frame->height;
    f.fourcc       = frame->fourcc;
    f.timestamp_us = frame->timestamp_us;
    f.seq          = frame->seq;
    f.slot         = frame->_slot;
    f.generation   = frame->_generation;
    f.owned        = frame->_owned;
    return video_raw_sink_release(sdk_sink(sink), &f);
}

esp_err_t zc_camera_raw_sink_set_enabled(zc_camera_raw_sink_handle_t sink, bool enabled)
{
    if (sink == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    return video_raw_sink_set_enabled(sdk_sink(sink), enabled);
}

/* ── The camera as a frame source (app_frame.h) ────────────────────────────
 * A thin adapter: a route opens a CONVERTED raw sink (media_stream's hardware
 * converter does the scaling and colour conversion). The frame handed out is
 * held in the handle until the route gives it back. */

typedef struct {
    zc_camera_raw_sink_handle_t raw;
    zc_camera_frame_t           raw_held;
} zc_frame_route_src_t;

static esp_err_t frames_open(const app_frame_want_t *want, void **handle)
{
    if (want == NULL || handle == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    *handle = NULL;
    const char *name = want->name ? want->name : "frames";
    zc_frame_route_src_t *src = (zc_frame_route_src_t *)calloc(1, sizeof(*src));
    if (src == NULL) {
        return ESP_ERR_NO_MEM;
    }
    zc_camera_raw_req_t req = {};
    req.name        = name;
    req.want_width  = want->width;
    req.want_height = want->height;
    req.fps_limit   = want->fps;
    switch (want->format) {
    case APP_FRAME_RGB565: req.want_fourcc = ZC_CAMERA_FOURCC_RGB565; break;
    case APP_FRAME_RGB888: req.want_fourcc = ZC_CAMERA_FOURCC_RGB24;  break;
    default:
        ESP_LOGE(TAG, "frames '%s': the camera converts to RGB565 or RGB888, not format %d",
                 name, (int)want->format);
        free(src);
        return ESP_ERR_NOT_SUPPORTED;
    }
    esp_err_t err = raw_sink_open(&req, &src->raw, false);   /* set_active starts the camera */
    if (err != ESP_OK) {
        free(src);
        return err;
    }
    *handle = src;
    return ESP_OK;
}

static esp_err_t frames_acquire(void *handle, app_frame_t *frame, uint32_t timeout_ms)
{
    zc_frame_route_src_t *src = (zc_frame_route_src_t *)handle;
    if (src == NULL || frame == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    *frame = {};
    esp_err_t err = zc_camera_raw_sink_acquire(src->raw, &src->raw_held, timeout_ms);
    if (err != ESP_OK) {
        return err;
    }
    frame->data         = src->raw_held.data;
    frame->len          = src->raw_held.len;
    frame->width        = src->raw_held.width;
    frame->height       = src->raw_held.height;
    frame->stride       = src->raw_held.stride;
    frame->format       = src->raw_held.fourcc == ZC_CAMERA_FOURCC_RGB24 ? APP_FRAME_RGB888 : APP_FRAME_RGB565;
    frame->flags        = APP_FRAME_SYNC;
    frame->timestamp_us = src->raw_held.timestamp_us;
    frame->seq          = src->raw_held.seq;
    frame->ctx          = &src->raw_held;
    return ESP_OK;
}

static esp_err_t frames_release(void *handle, const app_frame_t *frame)
{
    zc_frame_route_src_t *src = (zc_frame_route_src_t *)handle;
    if (src == NULL || frame == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (frame->ctx != &src->raw_held) {
        return ESP_ERR_INVALID_ARG;
    }
    return zc_camera_raw_sink_release(src->raw, &src->raw_held);
}

/* A route gates delivery, and one that wants frames starts the camera: a start
 * that failed (a sensor that did not answer at boot) is refused here, and the
 * route asks again, so the camera comes up once it can. */
static esp_err_t frames_set_active(void *handle, bool active)
{
    zc_frame_route_src_t *src = (zc_frame_route_src_t *)handle;
    if (src == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    if (active) {
        esp_err_t err = zc_camera_ensure_started();
        if (err != ESP_OK) {
            return err;
        }
    }
    return zc_camera_raw_sink_set_enabled(src->raw, active);
}

static esp_err_t frames_close(void *handle)
{
    zc_frame_route_src_t *src = (zc_frame_route_src_t *)handle;
    if (src == NULL) {
        return ESP_ERR_INVALID_ARG;
    }
    esp_err_t err = zc_camera_raw_sink_close(src->raw);
    free(src);
    return err;
}

const app_frame_source_t zc_camera_frames = {  /* C linkage from app_vision.h */
    frames_open,
    frames_acquire,
    frames_release,
    frames_set_active,
    frames_close,
};
