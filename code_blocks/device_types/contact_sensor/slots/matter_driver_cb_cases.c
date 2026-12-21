/* attribute::update() cannot set this value, so call the cluster's setter.
 * Hold the Matter lock: this runs outside the Matter thread. */
if (param_id == {{cfg.state_param}}) {
    s_from_driver = true;
    {
        esp_matter::lock::ScopedChipStackLock lk(portMAX_DELAY);
        /* true = contact, false = no contact */
        auto *state_cluster = chip::app::Clusters::BooleanState::FindClusterOnEndpoint(s_{{prefix_lc}}_endpoint_id);
        if (state_cluster) (void)state_cluster->SetStateValue(val.b);
        else ESP_LOGW(TAG, "{{prefix_lc}}: state not sent, cluster not ready");
    }
    s_from_driver = false;
}
