{{#if cfg.place != card}}
{
#if ZC_{{prefix}}_PLACE == ZC_W_PLACE_overlay
    /* Full screen while shown, over everything; a tap on it goes no further. */
    lv_obj_t *layer = lv_obj_create(lv_layer_top());
    lv_obj_set_size(layer, lv_pct(100), lv_pct(100));
    lv_obj_set_style_bg_color(layer, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(layer, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(layer, 0, 0);
    lv_obj_set_style_radius(layer, 0, 0);
    lv_obj_set_style_pad_all(layer, 0, 0);
    lv_obj_set_flex_flow(layer, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(layer, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_remove_flag(layer, LV_OBJ_FLAG_SCROLLABLE);
    s_{{prefix_lc}}_root = layer;
    {{prefix_lc}}_build(layer);
#else
    /* In the region at its edge and alignment, after the widgets before it. */
    lv_obj_t *region = app_display_region(ZC_W_POS_{{cfg.position}}, ZC_W_ALIGN_{{cfg.align}});
    if (region != NULL) {
        {{prefix_lc}}_build(region);
    }
#endif
}
{{/if}}
