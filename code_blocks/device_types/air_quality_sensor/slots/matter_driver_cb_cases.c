/* attribute::update() cannot set this value, so call the cluster's setter.
 * Hold the Matter lock: this runs outside the Matter thread. */
if (param_id == {{cfg.air_quality_param}}) {
    s_from_driver = true;
    {
        esp_matter::lock::ScopedChipStackLock lk(portMAX_DELAY);
        chip::app::Clusters::AirQualityCluster *air_quality_cluster = zc_aq_cluster(s_{{prefix_lc}}_endpoint_id);
        if (!air_quality_cluster) {
            ESP_LOGW(TAG, "{{prefix_lc}}: air quality not sent, cluster not ready");
        } else {
            chip::Protocols::InteractionModel::Status status =
                air_quality_cluster->SetAirQuality(static_cast<chip::app::Clusters::AirQuality::AirQualityEnum>(val.u8));
            if (status != chip::Protocols::InteractionModel::Status::Success) {
                ESP_LOGW(TAG, "{{prefix_lc}}: air quality %u refused (status 0x%02x)",
                         (unsigned)val.u8, (unsigned)chip::to_underlying(status));
            }
        }
    }
    s_from_driver = false;
}
{{#if cfg.co2_ppm_param}}
if (param_id == {{cfg.co2_ppm_param}}) {
    /* Code-driven cluster: attribute::update() cannot write it (it returns
     * ESP_ERR_NOT_SUPPORTED) — push into the registered server object. */
    zc_aq_conc_set(s_{{prefix_lc}}_endpoint_id, chip::app::Clusters::CarbonDioxideConcentrationMeasurement::Id, (float)val.u16);
}
{{/if}}
{{#if cfg.pm25_param}}
if (param_id == {{cfg.pm25_param}}) {
    s_from_driver = true;
    esp_matter_attr_val_t mval = esp_matter_nullable_float(nullable<float>((float)val.u16));
    esp_err_t err = esp_matter::attribute::update(s_{{prefix_lc}}_endpoint_id,
        chip::app::Clusters::Pm25ConcentrationMeasurement::Id,
        chip::app::Clusters::Pm25ConcentrationMeasurement::Attributes::MeasuredValue::Id, &mval);
    if (err != ESP_OK) ESP_LOGW(TAG, "{{prefix_lc}}: PM2.5 update failed: %s", esp_err_to_name(err));
    s_from_driver = false;
}
{{/if}}
{{#if cfg.tvoc_param}}
if (param_id == {{cfg.tvoc_param}}) {
    /* Code-driven cluster: attribute::update() cannot write it (it returns
     * ESP_ERR_NOT_SUPPORTED) — push into the registered server object. */
    zc_aq_conc_set(s_{{prefix_lc}}_endpoint_id, chip::app::Clusters::TotalVolatileOrganicCompoundsConcentrationMeasurement::Id, (float)val.u16);
}
{{/if}}
