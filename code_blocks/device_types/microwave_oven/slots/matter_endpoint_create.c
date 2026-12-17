{
    esp_matter::endpoint::microwave_oven::config_t {{prefix_lc}}_cfg;
    /* MicrowaveOvenControl mandates PowerAsNumber; default feature_flags=0 aborts at boot. */
    {{prefix_lc}}_cfg.microwave_oven_control.feature_flags |= esp_matter::cluster::microwave_oven_control::feature::power_as_number::get_id();
    esp_matter::endpoint_t *ep = esp_matter::endpoint::microwave_oven::create(
        node, &{{prefix_lc}}_cfg, ENDPOINT_FLAG_NONE, NULL);
    if (!ep) { ESP_LOGE(TAG, "Failed to create {{prefix_lc}} endpoint"); return ESP_FAIL; }
    s_{{prefix_lc}}_endpoint_id = esp_matter::endpoint::get_id(ep);
    ESP_LOGI(TAG, "{{prefix_lc}}: microwave_oven endpoint id=%d", s_{{prefix_lc}}_endpoint_id);
}
