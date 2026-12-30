{
    /* Adopt-or-create the unit (see zc_adc_unit_acquire), and fail CLOSED:
       one absent light reading must not boot-loop the product. The poll then
       finds no handle and stays quiet; this line is the report. */
    adc_oneshot_unit_handle_t {{prefix_lc}}_unit = NULL;
    esp_err_t {{prefix_lc}}_err = zc_adc_unit_acquire((adc_unit_t){{prefix}}_ADC_UNIT, &{{prefix_lc}}_unit);
    if ({{prefix_lc}}_err == ESP_OK) {
        adc_oneshot_chan_cfg_t {{prefix_lc}}_chan_cfg = {
            .atten = (adc_atten_t){{prefix}}_ADC_ATTEN,
            .bitwidth = ADC_BITWIDTH_DEFAULT,
        };
        {{prefix_lc}}_err = adc_oneshot_config_channel({{prefix_lc}}_unit, (adc_channel_t){{prefix}}_ADC_CHANNEL, &{{prefix_lc}}_chan_cfg);
    }
    if ({{prefix_lc}}_err != ESP_OK) {
        ESP_LOGE(TAG, "ADC photodiode {{prefix_lc}}: unit=%d ch=%d unavailable (%s) — light reading disabled",
                 {{prefix}}_ADC_UNIT, {{prefix}}_ADC_CHANNEL, esp_err_to_name({{prefix_lc}}_err));
    } else {
        s_{{prefix_lc}}_adc = {{prefix_lc}}_unit;
        ESP_LOGI(TAG, "ADC photodiode {{prefix_lc}}: unit=%d ch=%d", {{prefix}}_ADC_UNIT, {{prefix}}_ADC_CHANNEL);
{{#if cfg.falls_with_light}}
        adc_cali_handle_t {{prefix_lc}}_cali = NULL;
#if ADC_CALI_SCHEME_CURVE_FITTING_SUPPORTED
        adc_cali_curve_fitting_config_t {{prefix_lc}}_cc = {};
        {{prefix_lc}}_cc.unit_id = (adc_unit_t){{prefix}}_ADC_UNIT;
        {{prefix_lc}}_cc.chan = (adc_channel_t){{prefix}}_ADC_CHANNEL;
        {{prefix_lc}}_cc.atten = (adc_atten_t){{prefix}}_ADC_ATTEN;
        {{prefix_lc}}_cc.bitwidth = ADC_BITWIDTH_DEFAULT;
        if (adc_cali_create_scheme_curve_fitting(&{{prefix_lc}}_cc, &{{prefix_lc}}_cali) != ESP_OK) {{prefix_lc}}_cali = NULL;
#elif ADC_CALI_SCHEME_LINE_FITTING_SUPPORTED
        adc_cali_line_fitting_config_t {{prefix_lc}}_lc = {};
        {{prefix_lc}}_lc.unit_id = (adc_unit_t){{prefix}}_ADC_UNIT;
        {{prefix_lc}}_lc.atten = (adc_atten_t){{prefix}}_ADC_ATTEN;
        {{prefix_lc}}_lc.bitwidth = ADC_BITWIDTH_DEFAULT;
        if (adc_cali_create_scheme_line_fitting(&{{prefix_lc}}_lc, &{{prefix_lc}}_cali) != ESP_OK) {{prefix_lc}}_cali = NULL;
#endif
        if ({{prefix_lc}}_cali != NULL) {
            s_{{prefix_lc}}_adc_top = {{prefix_lc}}_adc_top_count({{prefix_lc}}_cali);
#if ADC_CALI_SCHEME_CURVE_FITTING_SUPPORTED
            adc_cali_delete_scheme_curve_fitting({{prefix_lc}}_cali);
#elif ADC_CALI_SCHEME_LINE_FITTING_SUPPORTED
            adc_cali_delete_scheme_line_fitting({{prefix_lc}}_cali);
#endif
        }
        ESP_LOGI(TAG, "ADC photodiode {{prefix_lc}}: dark (the pin at %d mV) reads %d of %d",
                 {{prefix}}_ADC_SUPPLY_MV, s_{{prefix_lc}}_adc_top, {{prefix}}_ADC_RAW_MAX);
{{/if}}    }
}
