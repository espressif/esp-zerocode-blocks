/* attribute::update() cannot set this value, so call the cluster's setter.
 * Hold the Matter lock: this runs outside the Matter thread. */
if (param_id == {{cfg.value_param}}) {
    s_from_driver = true;
    {
        esp_matter::lock::ScopedChipStackLock lk(portMAX_DELAY);
        CHIP_ERROR err = chip::app::Clusters::IlluminanceMeasurement::SetMeasuredValue(
            s_{{prefix_lc}}_endpoint_id, chip::app::DataModel::MakeNullable({{prefix_lc}}_matter_lux_encode(val.u16)));
        if (err != CHIP_NO_ERROR) ESP_LOGW(TAG, "{{prefix_lc}}: illuminance update failed: %" CHIP_ERROR_FORMAT, err.Format());
    }
    s_from_driver = false;
}
