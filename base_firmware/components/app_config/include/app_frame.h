/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ESP ZeroCode AI - Frames
 *
 * A frame is a picture in memory that says what it is: raw pixels with their
 * size, row stride and pixel format, or one encoded unit (an H.264/H.265
 * access unit, a JPEG) with its codec and whether it is a keyframe. A block that
 * produces frames (a camera, a thermal sensor, a decoder) PROVIDES a video
 * stream under a name; blocks that consume them (a screen, a detector, a file
 * writer, an uploader) READ it by that name. Neither knows the other.
 *
 * A product joins them in each block's cfg, the way driver params are:
 *
 *     - block: behaviors/display_frame
 *       prefix: VIEW
 *       cfg: { input_video: CAMERA }    # device_types/camera's output_video
 *
 * and the generator writes the pump (components/app_frames), one ROUTE per
 * reader: it opens the provider asking for the first format the reader takes
 * that the provider can deliver, at the reader's size and rate, then hands
 * every frame to the reader's show function. A provider that converts in
 * hardware (vision's camera, through media_stream's converted sinks) delivers
 * frames the reader can take as they are. A reader that wants frames only some
 * of the time (a detector that is disarmed) names an `active` function; while
 * it answers false the pump stops pulling and tells the provider, which stops
 * delivering to that route. A stream has one provider and any number of
 * readers; each costs a route.
 *
 * A BLOCK DECLARES ITS SIDE in block.yml — data, not code:
 *
 *     provides_video:               # the block exports an app_frame_source_t
 *       name: "{{cfg.output_video}}"
 *       symbol: zc_camera_frames
 *       header: app_vision.h
 *       component: app_vision
 *       formats: [rgb565, rgb888]   # what it can deliver
 *
 *     reads_video:                  # the block exports esp_err_t f(const app_frame_t *)
 *       name: "{{cfg.input_video}}"
 *       show: "{{prefix_lc}}_show"
 *       header: app_config.h
 *       component: app_display
 *       formats: [rgb565]           # what it takes, preferred first
 *       width: "{{cfg.width}}"
 *       height: "{{cfg.height}}"
 *
 * Header-only and dependency-free on purpose: app_config is reachable from
 * every app_* component.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/** What a frame's bytes are. */
typedef enum {
    /* raw pixels */
    APP_FRAME_RGB565 = 0, /* 16 bit, little-endian in memory (LVGL's native order) */
    APP_FRAME_RGB565_BE,  /* 16 bit, byte-swapped (the wire order of most SPI panels) */
    APP_FRAME_RGB888,     /* 3 bytes per pixel, R then G then B */
    APP_FRAME_GRAY8,      /* 1 byte of luma per pixel */
    /* encoded: one unit per frame */
    APP_FRAME_H264 = 0x100, /* an Annex-B access unit */
    APP_FRAME_H265,         /* an Annex-B access unit */
    APP_FRAME_MJPEG,        /* one JPEG image */
} app_frame_format_t;

static inline bool app_frame_is_encoded(app_frame_format_t format)
{
    return format >= APP_FRAME_H264;
}

/** Bytes per pixel of a raw format (0 for an encoded one). */
static inline size_t app_frame_bpp(app_frame_format_t format)
{
    switch (format) {
    case APP_FRAME_RGB565:
    case APP_FRAME_RGB565_BE: return 2;
    case APP_FRAME_RGB888:    return 3;
    case APP_FRAME_GRAY8:     return 1;
    default:                  return 0;
    }
}

/** app_frame_t.flags */
#define APP_FRAME_SYNC  (1u << 0)  /* a reader can start here: an encoded unit that decodes on its own
                                     * (an H.264/H.265 IDR, every JPEG), and every raw frame */

/** A frame. BORROWED from its source: valid until the source gets it back. */
typedef struct {
    const uint8_t     *data;
    size_t             len;
    uint16_t           width;         /* 0 when an encoded source does not say */
    uint16_t           height;
    uint32_t           stride;        /* raw: bytes per row; 0 = width * bpp */
    app_frame_format_t format;
    uint32_t           flags;         /* APP_FRAME_SYNC */
    uint64_t           timestamp_us;
    uint32_t           seq;           /* monotonic; a gap means frames were dropped */
    void              *ctx;           /* the source's own bookkeeping — never touch */
} app_frame_t;

/** What a sink asks a source for. 0 = no preference (the source's own). */
typedef struct {
    app_frame_format_t format;
    uint16_t           width;
    uint16_t           height;
    uint8_t            fps;
    const char        *name;   /* who is asking, for the source's logs ("CAMERA -> VIEW") */
} app_frame_want_t;

/**
 * A frame source. One opened handle is one consumer; every successful
 * acquire is matched by exactly one release.
 *
 * open:       refusals happen here (a format or size the source cannot deliver,
 *             no resources left) — the caller logs and stays idle, never aborts.
 * acquire:    blocks up to timeout_ms; ESP_ERR_TIMEOUT means "no frame yet, retry".
 * set_active: optional (NULL = always delivering). false = nobody wants frames
 *             now: stop delivering, and give back whatever producing them holds.
 * close:      optional (NULL = a handle lives for the life of the image). Ends
 *             the consumer and gives back everything open took; the handle is
 *             gone. A consumer opened at run time (a preview, a snapshot) closes,
 *             or each open keeps a share of the source for good.
 */
typedef struct {
    esp_err_t (*open)(const app_frame_want_t *want, void **handle);
    esp_err_t (*acquire)(void *handle, app_frame_t *frame, uint32_t timeout_ms);
    esp_err_t (*release)(void *handle, const app_frame_t *frame);
    esp_err_t (*set_active)(void *handle, bool active);
    esp_err_t (*close)(void *handle);
} app_frame_source_t;

/** A frame sink: take one frame. Copies what it needs before returning.
 *  Called on the route's own pump task (priority 4, 8 KB stack), so possibly
 *  at the same time as the sink block's own task: guard what the two share. */
typedef esp_err_t (*app_frame_show_fn)(const app_frame_t *frame);

/** A sink that wants frames only some of the time says so here. Called on the
 *  route's pump task before every pull, like show. */
typedef bool (*app_frame_active_fn)(void);

#ifdef __cplusplus
}
#endif
