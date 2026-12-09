/* attribute::update() cannot set this value, so call the cluster's setter.
 * Hold the Matter lock: this runs outside the Matter thread. */
if (param_id == {{cfg.occupied_param}}) {
    s_from_driver = true;
    {
        esp_matter::lock::ScopedChipStackLock lk(portMAX_DELAY);
        auto *occupancy_cluster = chip::app::Clusters::OccupancySensing::FindClusterOnEndpoint(s_{{prefix_lc}}_endpoint_id);
        if (occupancy_cluster) occupancy_cluster->SetOccupancy(val.b);
        else ESP_LOGW(TAG, "{{prefix_lc}}: occupancy not sent, cluster not ready");
    }
    s_from_driver = false;
}
