{
    esp_matter::endpoint::humidity_sensor::config_t {{prefix_lc}}_cfg;
    /* 0-100 %RH, in 0.01 % units. esp_matter 1.6.0 defaults both to 0, which
     * CHIP aborts on at boot. The casts pick the value overload, not null. */
    {{prefix_lc}}_cfg.relative_humidity_measurement.min_measured_value = (uint16_t)0;
    {{prefix_lc}}_cfg.relative_humidity_measurement.max_measured_value = (uint16_t)10000;
    esp_matter::endpoint_t *ep = esp_matter::endpoint::humidity_sensor::create(
        node, &{{prefix_lc}}_cfg, ENDPOINT_FLAG_NONE, NULL);
    if (!ep) {
        ESP_LOGE(TAG, "Failed to create {{prefix_lc}} endpoint");
        return ESP_FAIL;
    }
    s_{{prefix_lc}}_endpoint_id = esp_matter::endpoint::get_id(ep);
    ESP_LOGI(TAG, "{{prefix_lc}}: humidity_sensor endpoint id=%d", s_{{prefix_lc}}_endpoint_id);
}
