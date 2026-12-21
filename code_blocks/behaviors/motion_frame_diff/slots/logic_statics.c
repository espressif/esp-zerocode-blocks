/* {{prefix_lc}}: frame-difference motion detection over decimated luma.
 *
 * A frame SINK: the route's pump calls {{prefix_lc}}_show() with each frame, on
 * its own task, at {{prefix}}_FPS. Reference frame in DRAM ({{prefix}}_W *
 * {{prefix}}_H bytes), not PSRAM: the comparison touches every byte on every
 * frame, and PSRAM reads would make it markedly slower for no benefit. */
static uint8_t s_{{prefix_lc}}_prev[{{prefix}}_W * {{prefix}}_H];
static bool    s_{{prefix_lc}}_have_prev   = false;
static bool    s_{{prefix_lc}}_motion      = false;
static int64_t s_{{prefix_lc}}_last_motion = 0;
static int64_t s_{{prefix_lc}}_first_us    = 0;   /* when the first frame arrived */

/* Motion is a bool on the param bus: motion_param. Whoever needs it — an
 * occupancy device, a record gate, a status widget — reads that param, so the
 * detector knows none of them and two detectors are two params. */
static void {{prefix_lc}}_report(bool motion)
{
    app_driver_param_val_t v = {};
    v.b = motion;
    app_driver_set_param({{cfg.motion_param}}, v, APP_DRIVER_SOURCE_LOCAL);
}

/* The hold ran out: motion is cleared. From show() as frames arrive, and from
 * active(), which the route asks before every pull whether a frame comes or
 * not — so a camera that stops sending does not leave motion reported. */
static void {{prefix_lc}}_expire(int64_t now_ms)
{
    if (s_{{prefix_lc}}_motion && (now_ms - s_{{prefix_lc}}_last_motion) >= {{prefix}}_HOLD_MS) {
        s_{{prefix_lc}}_motion = false;
        ESP_LOGI(TAG, "{{prefix_lc}}: motion cleared");
        {{prefix_lc}}_report(false);
    }
}

/* A source's first frames are not a scene: a camera starts dark and its
 * exposure settles over about a second. Compare only after that. */
#define {{prefix}}_WARMUP_US 1000000

/* 8-bit luma of one pixel. RGB565 weights are BT.601 (77/150/29 of 256) on the
 * channels widened to 8 bit. */
static inline uint8_t {{prefix_lc}}_luma(const uint8_t *p, app_frame_format_t format)
{
    if (format == APP_FRAME_GRAY8) {
        return p[0];
    }
    const uint16_t v = (uint16_t)(p[0] | (p[1] << 8));  /* little-endian */
    const uint32_t r = (uint32_t)((v >> 11) & 0x1f) << 3;
    const uint32_t g = (uint32_t)((v >> 5) & 0x3f) << 2;
    const uint32_t b = (uint32_t)(v & 0x1f) << 3;
    return (uint8_t)((r * 77 + g * 150 + b * 29) >> 8);
}

/* Armed? Asked by the route before every pull. Disarming clears a motion still
 * being reported and drops the reference, so re-arming starts from a fresh
 * frame (with the warm-up) instead of diffing against a stale one. */
extern "C" bool {{prefix_lc}}_active(void)
{
{{#if cfg.enable_param}}
    app_driver_param_val_t v = {};
    app_driver_get_param({{cfg.enable_param}}, &v);
    if (!v.b) {
        if (s_{{prefix_lc}}_motion) {
            s_{{prefix_lc}}_motion = false;
            ESP_LOGI(TAG, "{{prefix_lc}}: motion cleared (disarmed)");
            {{prefix_lc}}_report(false);
        }
        s_{{prefix_lc}}_have_prev   = false;
        s_{{prefix_lc}}_first_us    = 0;
        s_{{prefix_lc}}_last_motion = 0;
        return false;
    }
{{/if}}
    {{prefix_lc}}_expire(esp_timer_get_time() / 1000);
    return true;
}

extern "C" esp_err_t {{prefix_lc}}_show(const app_frame_t *frame)
{
    if (frame == NULL || frame->data == NULL || frame->width == 0 || frame->height == 0) {
        return ESP_ERR_INVALID_ARG;
    }
    if (frame->format != APP_FRAME_GRAY8 && frame->format != APP_FRAME_RGB565) {
        return ESP_ERR_NOT_SUPPORTED;   /* the route negotiates one of these */
    }
    const size_t   bpp    = app_frame_bpp(frame->format);
    const uint32_t stride = frame->stride ? frame->stride : (uint32_t)(frame->width * bpp);
    const int      total  = {{prefix}}_W * {{prefix}}_H;
    const int      area   = (total * {{prefix}}_AREA_PCT) / 100;

    /* One pass: diff against the reference and store the new luma as the next
     * reference. A frame of another size is sampled to {{prefix}}_W x
     * {{prefix}}_H (an exact one is read pixel for pixel). */
    int changed = 0;
    for (int y = 0; y < {{prefix}}_H; y++) {
        const uint8_t *row  = frame->data + (size_t)((int64_t)y * frame->height / {{prefix}}_H) * stride;
        uint8_t       *prow = s_{{prefix_lc}}_prev + (size_t)y * {{prefix}}_W;
        for (int x = 0; x < {{prefix}}_W; x++) {
            const uint8_t l = {{prefix_lc}}_luma(row + (size_t)((int64_t)x * frame->width / {{prefix}}_W) * bpp,
                                                 frame->format);
            if (s_{{prefix_lc}}_have_prev) {
                int d = (int)l - (int)prow[x];
                if (d < 0) d = -d;
                if (d > {{prefix}}_PX_THRESH) changed++;
            }
            prow[x] = l;
        }
    }
    const int64_t now_us = esp_timer_get_time();
    if (s_{{prefix_lc}}_first_us == 0) {
        s_{{prefix_lc}}_first_us = now_us;
    }
    if (!s_{{prefix_lc}}_have_prev || now_us - s_{{prefix_lc}}_first_us < {{prefix}}_WARMUP_US) {
        s_{{prefix_lc}}_have_prev = true;
        return ESP_OK;              /* warming up: reference only, never motion */
    }

    const int64_t now_ms = now_us / 1000;
    if (changed > area) {
        s_{{prefix_lc}}_last_motion = now_ms;
        /* TRANSITIONS only: motion is a STATE on the param bus, and every
         * reader (an occupancy device, a record gate, a status widget) wants
         * its edges. */
        if (!s_{{prefix_lc}}_motion) {
            s_{{prefix_lc}}_motion = true;
            ESP_LOGI(TAG, "{{prefix_lc}}: motion detected (%d px changed)", changed);
            {{prefix_lc}}_report(true);
        }
    }
    {{prefix_lc}}_expire(now_ms);
    return ESP_OK;
}
