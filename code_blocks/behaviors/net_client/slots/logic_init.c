{
    esp_err_t err = net_client_init();
    if (err != ESP_OK) ESP_LOGE(TAG, "net_client: %s - no service will be reached", esp_err_to_name(err));
}
