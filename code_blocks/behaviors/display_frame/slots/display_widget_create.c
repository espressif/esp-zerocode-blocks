{
    lv_obj_t *host = parent;
{{#if cfg.full_screen}}
    /* A screen of our own; the framework's cards stay alive on theirs. */
    host = lv_obj_create(NULL);
    lv_obj_set_style_bg_color(host, lv_color_black(), 0);
    lv_obj_set_style_pad_all(host, 0, 0);
{{/if}}
    /* LVGL's own draw buffer: its rows are header.stride apart (padded to
     * LV_DRAW_BUF_STRIDE_ALIGN) and its data aligned for the renderer. */
    s_{{prefix_lc}}_buf = lv_draw_buf_create({{cfg.width}}, {{cfg.height}}, LV_COLOR_FORMAT_RGB565, LV_STRIDE_AUTO);
    if (s_{{prefix_lc}}_buf == NULL) {
        ESP_LOGE(TAG, "{{prefix_lc}}: no memory for a {{cfg.width}}x{{cfg.height}} picture");
        return;
    }

    lv_obj_t *frame = host;
    if (host == parent) {
        frame = lv_obj_create(parent);
        lv_obj_set_size(frame, lv_pct(100), {{cfg.height}});
        lv_obj_set_style_pad_all(frame, 0, 0);
        lv_obj_set_style_border_width(frame, 0, 0);
        lv_obj_remove_flag(frame, LV_OBJ_FLAG_SCROLLABLE);
    }
    s_{{prefix_lc}}_canvas = lv_canvas_create(frame);
    lv_canvas_set_draw_buf(s_{{prefix_lc}}_canvas, s_{{prefix_lc}}_buf);
    lv_canvas_fill_bg(s_{{prefix_lc}}_canvas, lv_color_black(), LV_OPA_COVER);
    lv_obj_center(s_{{prefix_lc}}_canvas);
    lv_obj_update_layout(frame);

    s_{{prefix_lc}}_up = true;
    ESP_LOGI(TAG, "{{prefix_lc}}: {{cfg.width}}x{{cfg.height}} picture ready");
{{#if cfg.full_screen}}
    lv_screen_load(host);
{{/if}}
}
