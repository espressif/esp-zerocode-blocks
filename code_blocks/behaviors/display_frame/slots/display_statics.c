/* {{prefix}}: a frame on the screen (behaviors/display_frame). */
static lv_obj_t *s_{{prefix_lc}}_canvas = NULL;
static lv_draw_buf_t *s_{{prefix_lc}}_buf = NULL;
static volatile bool s_{{prefix_lc}}_up = false;

/* One pixel of any app_frame_format_t as the canvas's RGB565. */
static inline uint16_t {{prefix_lc}}_px(const uint8_t *p, app_frame_format_t format)
{
    switch (format) {
    case APP_FRAME_RGB565:    return (uint16_t)(p[0] | (p[1] << 8));
    case APP_FRAME_RGB565_BE: return (uint16_t)((p[0] << 8) | p[1]);
    case APP_FRAME_RGB888:    return (uint16_t)(((p[0] & 0xF8) << 8) | ((p[1] & 0xFC) << 3) | (p[2] >> 3));
    case APP_FRAME_GRAY8:     return (uint16_t)(((p[0] & 0xF8) << 8) | ((p[0] & 0xFC) << 3) | (p[0] >> 3));
    default:                  return 0;
    }
}

extern "C" esp_err_t {{prefix_lc}}_show(const app_frame_t *f)
{
    if (f == NULL || f->data == NULL || f->width == 0 || f->height == 0) {
        return ESP_ERR_INVALID_ARG;
    }
    if (app_frame_is_encoded(f->format)) {
        return ESP_ERR_NOT_SUPPORTED;   /* pictures, not a stream: route raw frames here */
    }
    if (!s_{{prefix_lc}}_up) {
        return ESP_ERR_INVALID_STATE;
    }
    const int W = {{prefix}}_WIDTH, H = {{prefix}}_HEIGHT;
    const size_t bpp    = app_frame_bpp(f->format);
    const size_t stride = f->stride ? f->stride : (size_t)f->width * bpp;
    uint8_t *const out = s_{{prefix_lc}}_buf->data;
    const size_t out_stride = s_{{prefix_lc}}_buf->header.stride;
    /* The conversion runs under the LVGL lock, so the screen never shows half a
     * frame; a non-exact frame holds the lock for its per-pixel scale (route
     * the size the panel shows to keep it a row copy). */
    if (!lvgl_port_lock(100)) {
        return ESP_ERR_TIMEOUT;
    }
    if (f->format == APP_FRAME_RGB565 && f->width == W && f->height == H) {
        for (int y = 0; y < H; y++) {
            memcpy(out + (size_t)y * out_stride, f->data + (size_t)y * stride, (size_t)W * 2);
        }
    } else {
        /* Fit, then nearest-neighbour: the drawn area dw x dh at (ox, oy). */
        const bool stretch = {{cfg.stretch}};
        int dw = W, dh = H;
        if (!stretch) {
            if ((int64_t)f->width * H > (int64_t)f->height * W) {
                dh = (int)((int64_t)f->height * W / f->width);
            } else {
                dw = (int)((int64_t)f->width * H / f->height);
            }
            if (dw < 1) dw = 1;
            if (dh < 1) dh = 1;
        }
        const int ox = (W - dw) / 2, oy = (H - dh) / 2;
        if (dw != W || dh != H) {
            memset(out, 0, out_stride * (size_t)H);
        }
        for (int y = 0; y < dh; y++) {
            const uint8_t *row = f->data + (size_t)((int64_t)y * f->height / dh) * stride;
            uint16_t *dst = (uint16_t *)(out + (size_t)(oy + y) * out_stride) + ox;
            for (int x = 0; x < dw; x++) {
                dst[x] = {{prefix_lc}}_px(row + (size_t)((int64_t)x * f->width / dw) * bpp, f->format);
            }
        }
    }
    lv_obj_invalidate(s_{{prefix_lc}}_canvas);
    lvgl_port_unlock();
    return ESP_OK;
}
