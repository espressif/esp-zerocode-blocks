/* THE BUS IS SOMEBODY ELSE'S. Whoever owns this port created it — an earlier
 * peripherals/i2c_bus instance in a product that wires its own, or the board
 * manager on a board that owns the port — and ESP-IDF's own registry is the
 * join. So this block names a PORT, asks the driver for that port's bus, and
 * attaches ONE device to it. See CLAUDE.md → How an I2C block gets its bus. */
static i2c_master_dev_handle_t s_{{prefix_lc}}_i2c_dev = NULL;

static esp_err_t {{prefix_lc}}_i2c_attach(void)
{
    if (s_{{prefix_lc}}_i2c_dev != NULL) return ESP_OK;
    i2c_master_bus_handle_t {{prefix_lc}}_bus = NULL;
    esp_err_t {{prefix_lc}}_err = i2c_master_get_bus_handle((i2c_port_num_t){{prefix}}_AHT_PORT, &{{prefix_lc}}_bus);
    if ({{prefix_lc}}_err != ESP_OK) {
        /* Fail CLOSED, and say which port. Aborting would take a whole product
         * down for one absent sensor; staying quiet is how a device ends up
         * silent with nothing in any report saying why. */
        ESP_LOGE(TAG, "{{prefix_lc}}: no I2C bus on port %d (%s) — needs a bus provider EARLIER in the product, or a board that owns the port",
                 (int){{prefix}}_AHT_PORT, esp_err_to_name({{prefix_lc}}_err));
        return {{prefix_lc}}_err;
    }
    /* Field-by-field, not a designated-initializer list: these files compile as
     * C++, where initializer order is fixed and a nested flags struct makes the
     * positional form brittle. SCL speed is per DEVICE under this driver. */
    i2c_device_config_t {{prefix_lc}}_dev_cfg = {};
    {{prefix_lc}}_dev_cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    {{prefix_lc}}_dev_cfg.device_address = {{prefix}}_AHT_ADDR;
    {{prefix_lc}}_dev_cfg.scl_speed_hz = {{prefix}}_AHT_FREQ_HZ;
    {{prefix_lc}}_err = i2c_master_bus_add_device({{prefix_lc}}_bus, &{{prefix_lc}}_dev_cfg, &s_{{prefix_lc}}_i2c_dev);
    if ({{prefix_lc}}_err != ESP_OK) {
        ESP_LOGE(TAG, "{{prefix_lc}}: i2c_master_bus_add_device(0x%02x): %s",
                 (unsigned){{prefix}}_AHT_ADDR, esp_err_to_name({{prefix_lc}}_err));
        s_{{prefix_lc}}_i2c_dev = NULL;
    }
    return {{prefix_lc}}_err;
}

/* Set the part up (AHT10 manual §5.3 Table 9): the initialise command 0xE1
 * 0x08 0x00 (calibration enabled), then wait until it is idle again. Runs at
 * boot, and before a poll that follows a failed one: a part that lost power,
 * or was plugged in after boot, has forgotten it, and set up only at boot it
 * would read wrong until the next restart. Sent ALWAYS, not only when status
 * bit 3 (calibrated) is clear: the AHT10 drivers this was checked against
 * (ESPHome aht10, Tasmota aht1x, esp-idf-lib aht in AHT1x mode, Adafruit
 * AHTX0, AHTxx) initialise before their first reading, and it is harmless on a
 * part that is already calibrated.
 * NOT the AHT20's 0xBE — an AHT10 does not know that command, and a newer
 * AHT20 refuses this one, which is why this is a block of its own. Runs on
 * app_main's task or the poll task, never from a timer callback. */
static void {{prefix_lc}}_aht_init(void)
{
    uint8_t init[3] = { 0xE1, 0x08, 0x00 };
    if (i2c_master_transmit(s_{{prefix_lc}}_i2c_dev, init, sizeof(init), 50) != ESP_OK) return;  /* the poll will report it */
    /* Busy (status bit 7) while it takes the command in: wait that out rather
       than ask for a measurement in the middle of it. Five looks at most. */
    uint8_t st = 0x80;
    for (int i = 0; i < 5 && (st & 0x80); i++) {
        vTaskDelay(pdMS_TO_TICKS(10) + 1);
        if (i2c_master_receive(s_{{prefix_lc}}_i2c_dev, &st, 1, 50) != ESP_OK) return;
    }
}

/* The poll runs on the bus's poll task (app_driver_poll_every), where waiting
 * the conversion out is fine; on the shared esp_timer task it would stall
 * every other timer user in the product (button scanning, LED patterns, other
 * sensors) for 80 ms every poll. */
static esp_err_t {{prefix_lc}}_aht_trigger(void)
{
    uint8_t trig[3] = { 0xAC, 0x33, 0x00 };
    return i2c_master_transmit(s_{{prefix_lc}}_i2c_dev, trig, sizeof(trig), 50);
}

/* SIX bytes: status, then humidity and temperature at 20 bits each, sharing
 * byte 3 (manual §5.3, §6). An AHT10 has no CRC byte; a seventh byte read
 * here would be whatever the part pads with, and checking it as the AHT20's
 * CRC — what drivers/aht21 does — fails every reading. */
static esp_err_t {{prefix_lc}}_aht_fetch(int16_t *t_x100, int16_t *rh_x100)
{
    uint8_t buf[6] = {0};
    esp_err_t err = i2c_master_receive(s_{{prefix_lc}}_i2c_dev, buf, sizeof(buf), 50);
    if (err != ESP_OK) return err;
    if (buf[0] & 0x80) return ESP_ERR_NOT_FINISHED; /* still busy */
    /* Calibration bit clear: not set up since its power came on. With no CRC
       this is also all that refuses a frame of zeros, which would publish as
       -50 °C and 0 %RH. (A code the I2C driver itself never returns.) */
    if (!(buf[0] & 0x08)) return ESP_ERR_NOT_ALLOWED;
    uint32_t h_raw = ((uint32_t)buf[1] << 12) | ((uint32_t)buf[2] << 4) | ((uint32_t)buf[3] >> 4);
    uint32_t t_raw = (((uint32_t)buf[3] & 0x0F) << 16) | ((uint32_t)buf[4] << 8) | (uint32_t)buf[5];
    /* §6: RH = raw / 2^20 * 100, T = raw / 2^20 * 200 - 50, rounded to the
       nearest 0.01 (truncating would read 45 %RH as 44.99). */
    int32_t t = -5000 + (int32_t)((20000LL * (int64_t)t_raw + (1LL << 19)) >> 20);
    int32_t h =          (int32_t)((10000LL * (int64_t)h_raw + (1LL << 19)) >> 20);
    if (h < 0) h = 0;
    if (h > 10000) h = 10000;
    *t_x100  = (int16_t)t;
    *rh_x100 = (int16_t)h;
    return ESP_OK;
}

static uint32_t s_{{prefix_lc}}_aht_failures = 0;

static void {{prefix_lc}}_aht_report(esp_err_t err, int16_t t, int16_t h);

static void {{prefix_lc}}_aht_poll_cb(void *arg)
{
    (void)arg;
    int16_t t = 0, h = 0;
    if (s_{{prefix_lc}}_aht_failures) {{prefix_lc}}_aht_init();   /* it may have lost power, and its setup with it */
    esp_err_t err = {{prefix_lc}}_aht_trigger();
    if (err == ESP_OK) {
        /* "After the host sends a measurement command (0xAC), the delay is
           over 75ms" (manual §5.3). +1 tick: vTaskDelay(n) ends at the n-th
           tick boundary, so 80 ms could be up to a tick short. */
        vTaskDelay(pdMS_TO_TICKS(80) + 1);
        err = {{prefix_lc}}_aht_fetch(&t, &h);
        /* The manual gives the host's wait, not the chip's time: a slow part
           still says busy (status bit 7). Ask again a few times rather than
           drop the reading. */
        for (int i = 0; i < 3 && err == ESP_ERR_NOT_FINISHED; i++) {
            vTaskDelay(pdMS_TO_TICKS(10) + 1);
            err = {{prefix_lc}}_aht_fetch(&t, &h);
        }
    }
    {{prefix_lc}}_aht_report(err, t, h);
}

static void {{prefix_lc}}_aht_report(esp_err_t err, int16_t t, int16_t h)
{
    if (err == ESP_OK) {
        if (s_{{prefix_lc}}_aht_failures) {
            ESP_LOGI(TAG, "AHT10 {{prefix_lc}}: reading again after %lu failed poll(s)", (unsigned long)s_{{prefix_lc}}_aht_failures);
            s_{{prefix_lc}}_aht_failures = 0;
        }
        app_driver_param_val_t tv = { .i16 = t };
        app_driver_set_param({{cfg.temp_param}}, tv, APP_DRIVER_SOURCE_LOCAL);
        app_driver_param_val_t hv = { .i16 = h };
        app_driver_set_param({{cfg.humidity_param}}, hv, APP_DRIVER_SOURCE_LOCAL);
{{#if cfg.status_param}}
        app_driver_param_val_t ok = { .b = true };
        app_driver_set_param({{cfg.status_param}}, ok, APP_DRIVER_SOURCE_LOCAL);
{{/if}}
        return;
    }
    /* A failed read leaves the last values on the bus — they are still the
     * best reading there is — but says so: the first failure at WARN, then
     * once a minute, so a dead sensor is visible in the log without flooding
     * it. status_param (when composed) tells displays and publishers to show
     * "no data" instead of a stale number. */
    s_{{prefix_lc}}_aht_failures++;
    uint32_t per_minute = 60000UL / (uint32_t){{prefix}}_AHT_POLL_MS;
    if (per_minute == 0) per_minute = 1;
    if (s_{{prefix_lc}}_aht_failures == 1 || (s_{{prefix_lc}}_aht_failures % per_minute) == 0) {
        ESP_LOGW(TAG, "AHT10 {{prefix_lc}}: read failed (%s), %lu consecutive",
                 err == ESP_ERR_NOT_ALLOWED ? "not calibrated" : esp_err_to_name(err), (unsigned long)s_{{prefix_lc}}_aht_failures);
    }
{{#if cfg.status_param}}
    app_driver_param_val_t bad = { .b = false };
    app_driver_set_param({{cfg.status_param}}, bad, APP_DRIVER_SOURCE_LOCAL);
{{/if}}
}
