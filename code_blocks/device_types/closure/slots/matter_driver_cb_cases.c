if (param_id == {{cfg.motor_param}}) {
    /* attribute::update() cannot set MainState, so call the cluster's setter.
     * Hold the Matter lock: a local change runs outside the Matter thread. */
    using chip::app::Clusters::ClosureControl::MainStateEnum;
    esp_matter::lock::ScopedChipStackLock lk(portMAX_DELAY);
    auto *closure_cluster = chip::app::Clusters::ClosureControl::GetClusterInstance(s_{{prefix_lc}}_endpoint_id);
    if (!closure_cluster) {
        ESP_LOGW(TAG, "{{prefix_lc}}: main state not sent, cluster not ready");
    } else {
        CHIP_ERROR err = closure_cluster->SetMainState(val.i16 != 0 ? MainStateEnum::kMoving : MainStateEnum::kStopped);
        if (err != CHIP_NO_ERROR) ESP_LOGW(TAG, "{{prefix_lc}}: main state update failed: %" CHIP_ERROR_FORMAT, err.Format());
    }
}
