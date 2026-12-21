{
    esp_matter::endpoint::device_energy_management::config_t {{prefix_lc}}_cfg;
    /* DeviceEnergyManagement mandates exactly one of Power/State forecast reporting; default feature_flags=0 aborts at boot. */
    {{prefix_lc}}_cfg.device_energy_management.feature_flags |= esp_matter::cluster::device_energy_management::feature::power_forecast_reporting::get_id();
    esp_matter::endpoint_t *ep = esp_matter::endpoint::device_energy_management::create(
        node, &{{prefix_lc}}_cfg, ENDPOINT_FLAG_NONE, NULL);
    if (!ep) { ESP_LOGE(TAG, "Failed to create {{prefix_lc}} endpoint"); return ESP_FAIL; }
    s_{{prefix_lc}}_endpoint_id = esp_matter::endpoint::get_id(ep);
    ESP_LOGI(TAG, "{{prefix_lc}}: device_energy_management endpoint id=%d", s_{{prefix_lc}}_endpoint_id);
}
