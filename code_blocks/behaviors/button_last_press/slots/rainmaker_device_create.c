{
    /* On the device the product named (its instance comes before this one). */
    if (!s_{{cfg.device}}_device) {
        ESP_LOGE(TAG, "{{prefix_lc}}: device '{{cfg.device}}' is not created yet");
        return ESP_FAIL;
    }
    s_{{prefix_lc}}_last_press = esp_rmaker_param_create("{{cfg.label}}", "esp.param.timestamp",
        esp_rmaker_int(0), PROP_FLAG_READ);
    if (!s_{{prefix_lc}}_last_press) {
        ESP_LOGE(TAG, "{{prefix_lc}}: failed to create the param");
        return ESP_FAIL;
    }
    esp_rmaker_device_add_param(s_{{cfg.device}}_device, s_{{prefix_lc}}_last_press);
    (void)node;
}
