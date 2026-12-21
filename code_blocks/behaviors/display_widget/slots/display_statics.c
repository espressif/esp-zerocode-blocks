/* {{prefix}}: a {{cfg.kind}} widget, {{cfg.place}} (behaviors/display_widget). */
#define ZC_{{prefix}}_KIND  ZC_W_KIND_{{cfg.kind}}
#define ZC_{{prefix}}_PLACE ZC_W_PLACE_{{cfg.place}}
#define ZC_{{prefix}}_VT    ZC_W_VT_{{cfg.value_type}}
#define ZC_{{prefix}}_SIZE  ({{cfg.size}})
#define ZC_{{prefix}}_FROM_TEXT (ZC_{{prefix}}_KIND == ZC_W_KIND_text || ZC_{{prefix}}_KIND == ZC_W_KIND_qr)
{{#if cfg.param}}
#define ZC_{{prefix}}_PARAM {{cfg.param}}
{{/if}}
{{#if cfg.text_fn}}
#define ZC_{{prefix}}_TEXT_FN {{cfg.text_fn}}
extern "C" bool {{cfg.text_fn}}(char *out, size_t len);
{{/if}}
#if ZC_{{prefix}}_FROM_TEXT && !defined(ZC_{{prefix}}_TEXT_FN)
#error "display_widget {{prefix}}: kind {{cfg.kind}} shows the string text_fn gives — set text_fn"
#endif
#if ZC_{{prefix}}_FROM_TEXT && defined(ZC_{{prefix}}_PARAM)
#error "display_widget {{prefix}}: kind {{cfg.kind}} takes text_fn, not param"
#endif
#if !ZC_{{prefix}}_FROM_TEXT && !defined(ZC_{{prefix}}_PARAM)
#error "display_widget {{prefix}}: kind {{cfg.kind}} shows a param — set param"
#endif
#if !ZC_{{prefix}}_FROM_TEXT && defined(ZC_{{prefix}}_TEXT_FN)
#error "display_widget {{prefix}}: kind {{cfg.kind}} takes param, not text_fn"
#endif
#if (ZC_{{prefix}}_KIND == ZC_W_KIND_dot || ZC_{{prefix}}_KIND == ZC_W_KIND_flag || ZC_{{prefix}}_KIND == ZC_W_KIND_icon) && ZC_{{prefix}}_VT != ZC_W_VT_bool
#error "display_widget {{prefix}}: kind {{cfg.kind}} shows a bool — value_type must be bool"
#endif
#if (ZC_{{prefix}}_KIND == ZC_W_KIND_value || ZC_{{prefix}}_KIND == ZC_W_KIND_bar) && ZC_{{prefix}}_VT == ZC_W_VT_bool
#error "display_widget {{prefix}}: kind {{cfg.kind}} shows a number — set value_type to the param's type (u8, i16, u16, u32)"
#endif
#if ZC_{{prefix}}_KIND == ZC_W_KIND_qr && ZC_{{prefix}}_SIZE != 0 && ZC_{{prefix}}_SIZE < ZC_W_QR_MIN_PX
#error "display_widget {{prefix}}: size must be 0 (fit the screen) or at least 96 px — a phone cannot read a smaller code"
#endif
#if ZC_{{prefix}}_KIND == ZC_W_KIND_value && {{cfg.scale}} < 1
#error "display_widget {{prefix}}: scale must be at least 1"
#endif
#if ZC_{{prefix}}_KIND == ZC_W_KIND_bar && {{cfg.min}} >= {{cfg.max}}
#error "display_widget {{prefix}}: min must be less than max"
#endif
#if ZC_{{prefix}}_KIND == ZC_W_KIND_flag
static_assert(sizeof("{{cfg.text}}") > 1, "display_widget {{prefix}}: a flag is its text — set text (HEAT, OPEN)");
#endif

static lv_obj_t *s_{{prefix_lc}}_root  = NULL;   /* what is hidden: the card, the overlay, or the widget's box */
#define ZC_{{prefix}}_HAS_MARK (ZC_{{prefix}}_KIND == ZC_W_KIND_dot || ZC_{{prefix}}_KIND == ZC_W_KIND_bar || \
                               ZC_{{prefix}}_KIND == ZC_W_KIND_icon || ZC_{{prefix}}_KIND == ZC_W_KIND_qr)
#if ZC_{{prefix}}_HAS_MARK
static lv_obj_t *s_{{prefix_lc}}_mark  = NULL;   /* dot / bar / icon / QR canvas */
#endif
static lv_obj_t *s_{{prefix_lc}}_label = NULL;   /* text */
static lv_color_t s_{{prefix_lc}}_fg;
#if ZC_{{prefix}}_FROM_TEXT
static char s_{{prefix_lc}}_shown[256];          /* the string on screen now; "" when none */
#endif

#if ZC_{{prefix}}_KIND == ZC_W_KIND_qr
static lv_draw_buf_t s_{{prefix_lc}}_buf;
static void *s_{{prefix_lc}}_pixels = NULL;      /* the canvas's bytes: PSRAM when there is some */
static int s_{{prefix_lc}}_px = 0;               /* the code's side, quiet zone included */
static bool s_{{prefix_lc}}_painted = false;     /* the last code reached the canvas */

/* esp_qrcode_generate() calls this with the encoded symbol: paint it into the
 * canvas, black modules on white, scaled to fit. RGB565, not a 1-bit or L8
 * canvas: LVGL's software renderer draws single-channel images as a recoloured
 * mask, not as black on white. */
static void {{prefix_lc}}_paint(esp_qrcode_handle_t qr)
{
    s_{{prefix_lc}}_painted = false;
    const int modules = esp_qrcode_get_size(qr);
    int scale = s_{{prefix_lc}}_px / (modules + 2 * ZC_W_QR_QUIET);
    if (scale < 2) {
        ESP_LOGW(TAG, "{{prefix_lc}}: a %d-module code gets %d px a module at %d px; a phone may not read it",
                 modules, scale < 1 ? 1 : scale, s_{{prefix_lc}}_px);
    }
    if (scale < 1) {
        scale = 1;
    }
    const int px = (modules + 2 * ZC_W_QR_QUIET) * scale;
    if (s_{{prefix_lc}}_pixels == NULL || (int)s_{{prefix_lc}}_buf.header.w != px) {
        /* Not lv_draw_buf_create: that takes LVGL's own heap (64 KB here), which
         * one full-screen code would exhaust. The bytes come from PSRAM when
         * the chip has it, else internal RAM; the rows are LVGL's stride apart. */
        const uint32_t stride = lv_draw_buf_width_to_stride(px, LV_COLOR_FORMAT_RGB565);
        const size_t size = (size_t)stride * px;
        void *fresh = heap_caps_aligned_alloc(LV_DRAW_BUF_ALIGN, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (fresh == NULL) {
            fresh = heap_caps_aligned_alloc(LV_DRAW_BUF_ALIGN, size, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        }
        if (fresh == NULL) {
            ESP_LOGE(TAG, "{{prefix_lc}}: no memory for a %dx%d QR canvas (%u bytes)", px, px, (unsigned)size);
            return;
        }
        lv_draw_buf_init(&s_{{prefix_lc}}_buf, px, px, LV_COLOR_FORMAT_RGB565, stride, fresh, size);
        lv_canvas_set_draw_buf(s_{{prefix_lc}}_mark, &s_{{prefix_lc}}_buf);
        heap_caps_free(s_{{prefix_lc}}_pixels);
        s_{{prefix_lc}}_pixels = fresh;
    }
    lv_canvas_fill_bg(s_{{prefix_lc}}_mark, lv_color_white(), LV_OPA_COVER);
    uint8_t *bytes = (uint8_t *)s_{{prefix_lc}}_pixels;
    const uint32_t stride = s_{{prefix_lc}}_buf.header.stride;
    for (int y = 0; y < modules; y++) {
        for (int x = 0; x < modules; x++) {
            if (!esp_qrcode_get_module(qr, x, y)) {
                continue;
            }
            const int ox = (ZC_W_QR_QUIET + x) * scale;
            const int oy = (ZC_W_QR_QUIET + y) * scale;
            for (int r = 0; r < scale; r++) {
                memset(bytes + (size_t)(oy + r) * stride + (size_t)ox * 2, 0x00, (size_t)scale * 2);
            }
        }
    }
    lv_obj_invalidate(s_{{prefix_lc}}_mark);
    s_{{prefix_lc}}_painted = true;
}
#endif

/* On the LVGL task (lock held): read the source, then show, update or hide. */
static void {{prefix_lc}}_tick(lv_timer_t *t)
{
    (void)t;
    bool shown = true;
{{#if cfg.show_param}}
    shown = zc_w_read({{cfg.show_param}}, ZC_W_VT_bool) != 0;
{{/if}}
#if ZC_{{prefix}}_FROM_TEXT && defined(ZC_{{prefix}}_TEXT_FN)
    char text[sizeof(s_{{prefix_lc}}_shown)];
    if (shown && (!ZC_{{prefix}}_TEXT_FN(text, sizeof(text)) || text[0] == '\0')) {
        shown = false;
    }
#elif defined(ZC_{{prefix}}_PARAM)
    const int32_t raw = zc_w_read(ZC_{{prefix}}_PARAM, ZC_{{prefix}}_VT);
#if ZC_{{prefix}}_KIND == ZC_W_KIND_flag
    shown = shown && raw != 0;
#endif
#endif
    if (!shown) {
        lv_obj_add_flag(s_{{prefix_lc}}_root, LV_OBJ_FLAG_HIDDEN);
#if ZC_{{prefix}}_FROM_TEXT
        if (s_{{prefix_lc}}_shown[0] != '\0') {
            s_{{prefix_lc}}_shown[0] = '\0';
            ESP_LOGI(TAG, "{{prefix_lc}}: hidden");
        }
#endif
        return;
    }
#if ZC_{{prefix}}_FROM_TEXT && defined(ZC_{{prefix}}_TEXT_FN)
    if (strcmp(text, s_{{prefix_lc}}_shown) != 0) {
#if ZC_{{prefix}}_KIND == ZC_W_KIND_qr
        esp_qrcode_config_t cfg = {};
        cfg.display_func       = {{prefix_lc}}_paint;
        cfg.max_qrcode_version = 10;
        cfg.qrcode_ecc_level   = ESP_QRCODE_ECC_MED;
        if (esp_qrcode_generate(&cfg, text) != ESP_OK) {
            ESP_LOGE(TAG, "{{prefix_lc}}: could not encode a %u-char string", (unsigned)strlen(text));
            s_{{prefix_lc}}_painted = false;
        }
#else
        lv_label_set_text_fmt(s_{{prefix_lc}}_label, "%s%s%s", "{{cfg.text}}", "{{cfg.text}}"[0] ? " " : "", text);
#endif
        /* Remembered even when it could not be drawn, so a string that fails
         * is tried once, not on every tick. */
        strlcpy(s_{{prefix_lc}}_shown, text, sizeof(s_{{prefix_lc}}_shown));
#if ZC_{{prefix}}_KIND == ZC_W_KIND_qr
        if (s_{{prefix_lc}}_painted) {
            ESP_LOGI(TAG, "{{prefix_lc}}: shown: %s", text);
        }
#else
        ESP_LOGI(TAG, "{{prefix_lc}}: shown: %s", text);
#endif
    }
#if ZC_{{prefix}}_KIND == ZC_W_KIND_qr
    if (!s_{{prefix_lc}}_painted) {
        lv_obj_add_flag(s_{{prefix_lc}}_root, LV_OBJ_FLAG_HIDDEN);
        return;
    }
#endif
#elif defined(ZC_{{prefix}}_PARAM)
#if ZC_{{prefix}}_KIND == ZC_W_KIND_dot
    lv_obj_set_style_bg_opa(s_{{prefix_lc}}_mark, raw ? LV_OPA_COVER : LV_OPA_TRANSP, 0);
#elif ZC_{{prefix}}_KIND == ZC_W_KIND_value
    const int scale = {{cfg.scale}};
    const int decimals = {{cfg.decimals}};
    char value[48];
    if (decimals > 0) {
        snprintf(value, sizeof(value), "%s%s%.*f%s", "{{cfg.text}}", "{{cfg.text}}"[0] ? " " : "",
                 decimals, (double)raw / scale, "{{cfg.unit}}");
    } else {
        snprintf(value, sizeof(value), "%s%s%ld%s", "{{cfg.text}}", "{{cfg.text}}"[0] ? " " : "",
                 (long)(raw / scale), "{{cfg.unit}}");
    }
    lv_label_set_text(s_{{prefix_lc}}_label, value);
#elif ZC_{{prefix}}_KIND == ZC_W_KIND_bar
    lv_bar_set_value(s_{{prefix_lc}}_mark, raw, LV_ANIM_OFF);
#elif ZC_{{prefix}}_KIND == ZC_W_KIND_icon
    lv_obj_set_style_text_color(s_{{prefix_lc}}_mark,
                                raw ? s_{{prefix_lc}}_fg : lv_palette_main(LV_PALETTE_GREY), 0);
#endif
#endif
    lv_obj_remove_flag(s_{{prefix_lc}}_root, LV_OBJ_FLAG_HIDDEN);
#if ZC_{{prefix}}_PLACE == ZC_W_PLACE_overlay
    lv_obj_move_foreground(s_{{prefix_lc}}_root);   /* over the regions, and the overlay shown last */
#endif
}

/* Builds the widget into host (lock held). Hidden until its first tick has
 * read the source, so nothing shows that should not. */
static void {{prefix_lc}}_build(lv_obj_t *host)
{
#if ZC_W_DEFAULT_COLOR_{{cfg.color}}
    s_{{prefix_lc}}_fg = ZC_{{prefix}}_PLACE == ZC_W_PLACE_card
        ? lv_obj_get_style_text_color(host, LV_PART_MAIN) : lv_color_white();
#else
    s_{{prefix_lc}}_fg = ZC_W_COLOR_{{cfg.color}};
#endif
    lv_obj_t *box = zc_w_box(host, ZC_{{prefix}}_KIND == ZC_W_KIND_qr);
    if (s_{{prefix_lc}}_root == NULL) {
        s_{{prefix_lc}}_root = box;
    }

#if ZC_{{prefix}}_KIND == ZC_W_KIND_dot
    s_{{prefix_lc}}_mark = lv_obj_create(box);
    lv_obj_set_size(s_{{prefix_lc}}_mark, 12, 12);
    lv_obj_set_style_radius(s_{{prefix_lc}}_mark, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_border_width(s_{{prefix_lc}}_mark, 2, 0);
    lv_obj_set_style_border_color(s_{{prefix_lc}}_mark, s_{{prefix_lc}}_fg, 0);
    lv_obj_set_style_bg_color(s_{{prefix_lc}}_mark, s_{{prefix_lc}}_fg, 0);
    lv_obj_set_style_bg_opa(s_{{prefix_lc}}_mark, LV_OPA_TRANSP, 0);
    lv_obj_remove_flag(s_{{prefix_lc}}_mark, LV_OBJ_FLAG_CLICKABLE);
#elif ZC_{{prefix}}_KIND == ZC_W_KIND_bar
    s_{{prefix_lc}}_mark = lv_bar_create(box);
    lv_obj_set_size(s_{{prefix_lc}}_mark, 40, 8);
    lv_bar_set_range(s_{{prefix_lc}}_mark, {{cfg.min}}, {{cfg.max}});
    lv_obj_set_style_bg_color(s_{{prefix_lc}}_mark, s_{{prefix_lc}}_fg, LV_PART_INDICATOR);
#elif ZC_{{prefix}}_KIND == ZC_W_KIND_icon
    s_{{prefix_lc}}_mark = lv_label_create(box);
    lv_label_set_text(s_{{prefix_lc}}_mark, LV_SYMBOL_{{cfg.icon}});
#elif ZC_{{prefix}}_KIND == ZC_W_KIND_qr
    {
        lv_display_t *disp = lv_obj_get_display(host);
        const int32_t w = lv_display_get_horizontal_resolution(disp);
        const int32_t h = lv_display_get_vertical_resolution(disp);
        const int32_t side = w < h ? w : h;
        s_{{prefix_lc}}_px = ZC_{{prefix}}_SIZE != 0 ? ZC_{{prefix}}_SIZE
            : (ZC_{{prefix}}_PLACE == ZC_W_PLACE_overlay ? side * 3 / 4 : side / 2);
    }
    s_{{prefix_lc}}_mark = lv_canvas_create(box);
#endif

    /* The label: a value or text always; dot, flag, bar and qr only with text. */
    if (ZC_{{prefix}}_KIND == ZC_W_KIND_value || ZC_{{prefix}}_KIND == ZC_W_KIND_text ||
        (ZC_{{prefix}}_KIND != ZC_W_KIND_icon && "{{cfg.text}}"[0] != '\0')) {
        s_{{prefix_lc}}_label = lv_label_create(box);
        lv_label_set_text(s_{{prefix_lc}}_label, "{{cfg.text}}");
        lv_obj_set_style_text_color(s_{{prefix_lc}}_label, s_{{prefix_lc}}_fg, 0);
#if ZC_{{prefix}}_PLACE == ZC_W_PLACE_overlay
        lv_obj_set_style_text_font(s_{{prefix_lc}}_label, &lv_font_montserrat_28, 0);
#endif
#if ZC_{{prefix}}_KIND == ZC_W_KIND_bar
        lv_obj_move_to_index(s_{{prefix_lc}}_label, 0);   /* the prefix before the bar */
#endif
    }

    lv_obj_add_flag(s_{{prefix_lc}}_root, LV_OBJ_FLAG_HIDDEN);
    lv_timer_t *timer = lv_timer_create({{prefix_lc}}_tick, {{cfg.poll_ms}}, NULL);
    lv_timer_ready(timer);
}
