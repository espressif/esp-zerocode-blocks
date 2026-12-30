#ifndef ZC_ADC_UNIT_SHARED
#define ZC_ADC_UNIT_SHARED
/* ONE oneshot handle per ADC unit, shared by every block that reads one.
 * adc_oneshot_new_unit() CLAIMS the unit: a second call for the same unit
 * returns ESP_ERR_NOT_FOUND ("adcN is already in use"), and IDF keeps no
 * registry to look the first handle up again (unlike the I2C master driver,
 * which can be asked for a port's bus). So the first block to ask creates it and the
 * rest adopt it — two photodiodes, or one beside peripherals/adc_unit, used to
 * abort at boot. Guarded so the identical copy in each block's statics
 * compiles once; every copy must stay identical. */
static adc_oneshot_unit_handle_t s_zc_adc_units[SOC_ADC_PERIPH_NUM];
static esp_err_t zc_adc_unit_acquire(adc_unit_t unit, adc_oneshot_unit_handle_t *out)
{
    if ((unsigned)unit >= SOC_ADC_PERIPH_NUM) return ESP_ERR_INVALID_ARG;
    if (s_zc_adc_units[unit] == NULL) {
        adc_oneshot_unit_init_cfg_t cfg = {};
        cfg.unit_id = unit;
        esp_err_t err = adc_oneshot_new_unit(&cfg, &s_zc_adc_units[unit]);
        if (err != ESP_OK) {
            s_zc_adc_units[unit] = NULL;
            return err;
        }
    }
    *out = s_zc_adc_units[unit];
    return ESP_OK;
}
#endif

adc_oneshot_unit_handle_t s_{{prefix_lc}}_adc = NULL;
{{#if cfg.falls_with_light}}
/* The count this pin gives at the sensor's supply: where "dark" is. On a chip
 * whose converter spans more than the supply (ESP32-C6 at 12 dB reads about
 * 3.7 V at 4095) a pin at 3.3 V stops near 3600, and raw_max - raw would
 * leave darkness an eighth of the way up the scale. Found once at init from
 * the chip's own calibration; raw_max where the chip has none, or where the
 * converter tops out below the supply. */
int s_{{prefix_lc}}_adc_top = {{prefix}}_ADC_RAW_MAX;

static int {{prefix_lc}}_adc_top_count(adc_cali_handle_t cali)
{
    int mv = 0;
    if (adc_cali_raw_to_voltage(cali, {{prefix}}_ADC_RAW_MAX, &mv) != ESP_OK || mv <= {{prefix}}_ADC_SUPPLY_MV) {
        return {{prefix}}_ADC_RAW_MAX;
    }
    int lo = 0, hi = {{prefix}}_ADC_RAW_MAX;  /* the highest count that reads at most the supply */
    while (lo < hi) {
        int mid = (lo + hi + 1) / 2;
        if (adc_cali_raw_to_voltage(cali, mid, &mv) == ESP_OK && mv <= {{prefix}}_ADC_SUPPLY_MV) lo = mid;
        else hi = mid - 1;
    }
    return lo > 0 ? lo : {{prefix}}_ADC_RAW_MAX;
}
{{/if}}