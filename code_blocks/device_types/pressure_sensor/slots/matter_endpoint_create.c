{
    esp_matter::endpoint::pressure_sensor::config_t {{prefix_lc}}_cfg;
    /* Range unknown (null): it depends on the sensor. esp_matter 1.6.0
     * defaults both to 0, which CHIP aborts on at boot. */
    {{prefix_lc}}_cfg.pressure_measurement.min_measured_value = nullptr;
    {{prefix_lc}}_cfg.pressure_measurement.max_measured_value = nullptr;
    esp_matter::endpoint_t *ep = esp_matter::endpoint::pressure_sensor::create(
        node, &{{prefix_lc}}_cfg, ENDPOINT_FLAG_NONE, NULL);
    if (!ep) { ESP_LOGE(TAG, "Failed to create {{prefix_lc}} endpoint"); return ESP_FAIL; }
    s_{{prefix_lc}}_endpoint_id = esp_matter::endpoint::get_id(ep);
    ESP_LOGI(TAG, "{{prefix_lc}}: pressure_sensor endpoint id=%d", s_{{prefix_lc}}_endpoint_id);
}
