/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ESP ZeroCode AI - Vision Framework
 *
 * What lives here is the camera; what it sees is reported on the param bus by
 * the blocks that look at it, like any other driver.
 *
 *   zc_camera_*        THE CAMERA. There is exactly one: media_stream's capture
 *                      pump (zc_camera.cpp). Every consumer is a SINK on it —
 *                      a detector or preview is a raw sink (zc_camera_raw_sink_*),
 *                      a streaming transport takes the encoded interface and
 *                      registers its own encoded sink inside the SDK.
 *
 *     pump ──► raw-frame bus ──┬─ H.264 encoder sink ──► encoded bus ──► transports
 *                              └─ detectors, previews, inference
 *
 * ── WHY THE CAMERA LIVES IN VISION AND NOT IN A TRANSPORT ────────────────
 * More than one thing wants the frames at once — a stream, a detector, a second
 * streaming consumer — and a transport that owned the camera would let none of
 * them share it. One owner, N sinks, and the validator allows one camera owner
 * per image.
 *
 * ── TARGETS ──────────────────────────────────────────────────────────────
 * Nothing here is target-specific. The camera is whatever media_stream's pump
 * runs on; a target joins by media_stream supporting it and the framework
 * claiming it in `chips:`, with no code change here.
 *
 * The header itself includes no media_stream type: `zc_camera_encoded_if()`
 * returns `void *` (the transport knows its real type), and the frame vocabulary
 * below is declared here. The fourcc values are the V4L2 codes, so they compare
 * equal to the SDK's own constants.
 */

#pragma once

#include <esp_err.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "app_frame.h"

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t app_vision_init(void);

/* ══ The camera ════════════════════════════════════════════════════════════ */

/** Pixel formats, as FourCC. Values match the V4L2 codes of the same name, so
 *  one of these compares equal to a fourcc read straight out of a driver.
 *
 *  The converter outputs RGB565 or RGB24 only — no GREY, no YUV. A detector
 *  that wants luma asks for RGB565 and derives it (see behaviors/motion_frame_diff),
 *  and may accept GREY too, so it keeps working if a converter ever offers it. */
#define ZC_CAMERA_FOURCC(a, b, c, d) ((uint32_t)(a) | ((uint32_t)(b) << 8) | \
                                      ((uint32_t)(c) << 16) | ((uint32_t)(d) << 24))
#define ZC_CAMERA_FOURCC_GREY         ZC_CAMERA_FOURCC('G', 'R', 'E', 'Y') /* 8-bit luma */
#define ZC_CAMERA_FOURCC_RGB565       ZC_CAMERA_FOURCC('R', 'G', 'B', 'P')
#define ZC_CAMERA_FOURCC_RGB24        ZC_CAMERA_FOURCC('R', 'G', 'B', '3')
#define ZC_CAMERA_FOURCC_I420         ZC_CAMERA_FOURCC('Y', 'U', '1', '2')
#define ZC_CAMERA_FOURCC_YUYV         ZC_CAMERA_FOURCC('Y', 'U', 'Y', 'V')

/** What the camera is asked to capture and encode.
 *
 *  Set by the CAMERA DEVICE TYPE (device_types/camera), whose instance `cfg`
 *  carries it — which is why these are not Kconfig symbols any more. A framework
 *  block has no `cfg` to hang params on, so as long as the camera lived in a
 *  framework its geometry had to be Kconfig, target-agnostic, and invisible to
 *  the block catalog.
 *
 *  A REQUEST, NOT A SETTING. The pump tries the size and fps first, but the
 *  sensor's compiled-in modes decide: without that mode it falls back down a
 *  fixed list (1920x1080, 1280x720, ...), and bitrate is derived from the
 *  height. Read zc_camera_get_active_resolution() for what is actually running —
 *  it answers only while capture runs. */
typedef struct {
    uint16_t width;
    uint16_t height;
    uint8_t  fps;
    uint32_t bitrate_kbps;
} zc_camera_profile_t;

/** A raw frame handed to a raw sink. BORROWED: valid until you release it. */
typedef struct {
    const uint8_t *data;
    size_t         len;
    uint16_t       width;
    uint16_t       height;
    uint32_t       stride;       /* bytes per row; 0 = not a packed format (planar/semi-packed) */
    uint32_t       fourcc;       /* ZC_CAMERA_FOURCC_*: what `data` really holds */
    uint64_t       timestamp_us;
    uint32_t       seq;          /* monotonic; a gap means frames were dropped */
    /** Buffer-pool bookkeeping. Do not read, do not modify — pass the descriptor
     *  back to release() exactly as it came out of acquire(). A mutated
     *  descriptor is refused rather than corrupting the buffer pool. */
    uint8_t        _slot;
    uint8_t        _generation;
    bool           _owned;
} zc_camera_frame_t;

/** What a raw consumer asks for. Zero-initialise and set what you need. */
typedef struct {
    const char *name;         /* short, for logs and stats: "motion", "preview" */
    /* All three 0 = the native frame, unconverted (zero copy, pins a camera
     * buffer while you hold it). Set ANY of them and the frame is converted;
     * the ones left 0 default to: fourcc RGB565, size = the requested capture
     * profile. A format the converter cannot produce fails the open, by name. */
    uint32_t    want_fourcc;
    uint16_t    want_width;
    uint16_t    want_height;
    /** Deliver at most this many frames per second and drop the rest before
     *  they are ever queued. 0 = every frame. A detector running at 5 fps
     *  against a 30 fps camera should say 5 here rather than receive 30 and
     *  throw 25 away — the dropped frames then cost nothing at all. */
    uint8_t     fps_limit;
} zc_camera_raw_req_t;

/** Opaque raw-sink handle. */
typedef struct zc_camera_raw_sink_s *zc_camera_raw_sink_handle_t;

/* ── Lifecycle ──────────────────────────────────────────────────────────── */

/**
 * Start the camera now if any raw sink is open; otherwise leave the start to
 * the first streaming session. Called ONCE by the generated app_vision_init(),
 * after the `vision_node_init` slots have opened their sinks — so every one of
 * them receives the first frame.
 *
 * Frame routes start later, when a route wants frames (app_frames_start runs
 * from zc_behaviors_start, after every init). Why not always start: the SDK switches its encoder
 * off while no encoded sink is enabled, but a camera started with nobody
 * watching still captures from boot for nothing.
 */
esp_err_t zc_camera_start_if_consumers(void);

/**
 * Bring capture up now, if it is not already. Idempotent and safe from any task.
 *
 * Rarely needed: zc_camera_start_if_consumers() does this for sinks opened at
 * init, zc_camera_raw_sink_open() does it for sinks opened later, and a
 * streaming transport starts capture itself per session (the SDK's lifecycle is
 * reference counted). Call it only for a consumer that needs the camera running
 * with no sink of its own.
 */
esp_err_t zc_camera_ensure_started(void);

/* ── Consumer side ──────────────────────────────────────────────────────── */

/**
 * Set the requested capture profile. Called from a `vision_camera_cfg` slot —
 * i.e. by device_types/camera — before anything can start the camera.
 *
 * Last writer wins, and with one camera device type per product there is only
 * one writer. Calling it after the camera has started has no effect and logs.
 */
esp_err_t zc_camera_set_profile(const zc_camera_profile_t *profile);

/** The requested profile (defaults if nobody set one). */
void zc_camera_get_profile(zc_camera_profile_t *out);

/**
 * The encoded-video interface, for a streaming transport.
 *
 * A `media_stream_video_capture_t *` whose start/stop are counted (that is what
 * makes zc_camera_get_active_resolution() honest); every other op is the SDK's.
 * The transport hands it to its stack, which registers an encoded sink and
 * starts capture per session. NULL only if media_stream offers no capture on
 * this target.
 */
void *zc_camera_encoded_if(void);

/** What the camera is actually capturing, WHILE it captures.
 *
 *  ESP_ERR_INVALID_STATE when capture is not running (a streaming-only product
 *  before its first session), or whatever error media_stream reports. On any
 *  error use zc_camera_get_profile() — it is what the next capture start asks
 *  for. Prefer this over the profile for anything user-visible once it answers:
 *  a sensor without the requested mode falls back, and only this is true. */
esp_err_t zc_camera_get_active_resolution(uint16_t *width, uint16_t *height, uint8_t *fps);

/**
 * Open a raw-frame sink — the seam a detector, a preview or an inference block
 * consumes the camera through.
 *
 * PULL MODE, ALWAYS: acquire a frame, do your work, release it. There is no
 * push variant on purpose. Every raw consumer in this repo already owns a task
 * with a stack sized for its work (a detector's diff buffer, a model's 32 KB),
 * and pushing such a consumer through a callback just makes it copy the frame
 * into a queue of its own — the copy this whole design exists to avoid.
 *
 * The sink IS a media_stream raw sink: register, enable, done — no table of
 * our own. Converted when any of want_fourcc / want_width / want_height is set
 * (the camera buffer goes back to the driver as soon as the conversion ends, so
 * it pins nothing); passthrough otherwise. Latest-frame-wins, one frame queued.
 *
 * WHEN TO CALL: from a `vision_node_init` slot, which runs before the camera
 * starts — that is what guarantees the first frame. Calling later (a preview at
 * run time) is fine too: the camera is started for the new sink.
 *
 * Refusals happen HERE, never later: a format the converter cannot produce, the
 * sink limit (CONFIG_VIDEO_RAW_SINK_MAX), or the camera-buffer budget. `*out`
 * stays NULL and the consumer should log and stay disabled, not abort.
 *
 * @return ESP_OK; ESP_ERR_NOT_SUPPORTED (format); ESP_ERR_NOT_FOUND (sink limit);
 *         ESP_ERR_NO_MEM (buffer budget); ESP_ERR_INVALID_ARG.
 */
esp_err_t zc_camera_raw_sink_open(const zc_camera_raw_req_t *req,
                                  zc_camera_raw_sink_handle_t *out);

/**
 * Take the next frame. EVERY successful acquire MUST be matched by exactly one
 * release — an unreleased frame is a camera buffer the driver never gets back,
 * and enough of them stop capture.
 *
 * Always blocks up to `timeout_ms` before reporting a timeout, including before
 * the camera has started, so a plain acquire loop never spins.
 *
 * @param timeout_ms How long to wait; 0 polls.
 * @return ESP_OK;
 *         ESP_ERR_TIMEOUT — no frame yet (sink disabled, camera not started):
 *         retry;
 *         ESP_ERR_INVALID_STATE — you still hold the previous frame: release it;
 *         ESP_ERR_INVALID_ARG.
 */
esp_err_t zc_camera_raw_sink_acquire(zc_camera_raw_sink_handle_t sink,
                                     zc_camera_frame_t *frame, uint32_t timeout_ms);

/** Give a frame back, exactly as acquired. */
esp_err_t zc_camera_raw_sink_release(zc_camera_raw_sink_handle_t sink,
                                     const zc_camera_frame_t *frame);

/** Start or stop delivery to one sink. Independent per sink, safe from any
 *  task. Gates delivery only — it does not start or stop the camera. */
esp_err_t zc_camera_raw_sink_set_enabled(zc_camera_raw_sink_handle_t sink, bool enabled);

/** End a raw consumer: unregister it (draining a frame in flight) and give its
 *  share of the camera's buffers back, so the next open — or the encoder — has
 *  it. The handle is gone. */
esp_err_t zc_camera_raw_sink_close(zc_camera_raw_sink_handle_t sink);

/**
 * The camera as a video provider (app_frame.h) — what a block reading the
 * stream device_types/camera names (`input_video: CAMERA`) is fed from.
 *
 * Raw only (rgb565, rgb888): each reader is a CONVERTED raw sink above —
 * converted in hardware to the asked format and size, centre-cropped to its
 * aspect, at most `fps` a second; it counts against the camera-buffer budget
 * like any raw sink. A reader that wants frames starts the camera.
 */
extern const app_frame_source_t zc_camera_frames;

#ifdef __cplusplus
}
#endif
