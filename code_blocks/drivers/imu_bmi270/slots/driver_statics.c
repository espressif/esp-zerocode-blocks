{{#if cfg.board_device}}/* Weak, not included: app_driver gets the board manager's header only when
   another block asks for the component. On a board build the board manager
   is linked whole-archive and this resolves; otherwise it is null. */
extern "C" esp_err_t esp_board_manager_init_device_by_name(const char *dev_name) __attribute__((weak));
{{/if}}/* THE BUS IS SOMEBODY ELSE'S. Whoever owns this port created it — an earlier
 * peripherals/i2c_bus instance in a product that wires its own, or the board
 * manager on a board that owns the port — and ESP-IDF's own registry is the
 * join. So this block names a PORT, asks the driver for that port's bus, and
 * attaches ONE device to it. See CLAUDE.md → How an I2C block gets its bus. */
static i2c_master_dev_handle_t s_{{prefix_lc}}_i2c_dev = NULL;

static esp_err_t {{prefix_lc}}_i2c_attach(void)
{
    if (s_{{prefix_lc}}_i2c_dev != NULL) return ESP_OK;
    i2c_master_bus_handle_t {{prefix_lc}}_bus = NULL;
    esp_err_t {{prefix_lc}}_err = i2c_master_get_bus_handle((i2c_port_num_t){{prefix}}_IMU_PORT, &{{prefix_lc}}_bus);
    if ({{prefix_lc}}_err != ESP_OK) {
        /* Fail CLOSED, and say which port. Aborting would take a whole product
         * down for one absent sensor; staying quiet is how a device ends up
         * silent with nothing in any report saying why. */
        ESP_LOGE(TAG, "{{prefix_lc}}: no I2C bus on port %d (%s) — needs a bus provider EARLIER in the product, or a board that owns the port",
                 (int){{prefix}}_IMU_PORT, esp_err_to_name({{prefix_lc}}_err));
        return {{prefix_lc}}_err;
    }
    /* Field-by-field, not a designated-initializer list: these files compile as
     * C++, where initializer order is fixed and a nested flags struct makes the
     * positional form brittle. SCL speed is per DEVICE under this driver. */
    i2c_device_config_t {{prefix_lc}}_dev_cfg = {};
    {{prefix_lc}}_dev_cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
    {{prefix_lc}}_dev_cfg.device_address = {{prefix}}_IMU_ADDR;
    {{prefix_lc}}_dev_cfg.scl_speed_hz = {{prefix}}_IMU_FREQ_HZ;
    {{prefix_lc}}_err = i2c_master_bus_add_device({{prefix_lc}}_bus, &{{prefix_lc}}_dev_cfg, &s_{{prefix_lc}}_i2c_dev);
    if ({{prefix_lc}}_err != ESP_OK) {
        ESP_LOGE(TAG, "{{prefix_lc}}: i2c_master_bus_add_device(0x%02x): %s",
                 (unsigned){{prefix}}_IMU_ADDR, esp_err_to_name({{prefix_lc}}_err));
        s_{{prefix_lc}}_i2c_dev = NULL;
    }
    return {{prefix_lc}}_err;
}

/* {{prefix_lc}}: BMI270 accelerometer — tilt + motion.
 * Register access goes through the device handle attached above — the same
 * shape every other sensor block here uses, so they all share one bus. */


static bool s_{{prefix_lc}}_present = false;
static bool s_{{prefix_lc}}_range_warned = false;
static bool s_{{prefix_lc}}_init_warned = false;
static uint32_t s_{{prefix_lc}}_zero_reads = 0;
static bool s_{{prefix_lc}}_zero_warned = false;
/* Failed configuration uploads in a row, and when the next may start. One
   upload is ~8 KB of I2C (~0.8 s at 100 kHz) on the poll task every block on
   this bus shares, so a part that answers its CHIP_ID but never finishes
   initialising is retried with a growing pause rather than every period. */
static uint32_t s_{{prefix_lc}}_upload_fails = 0;
static int64_t s_{{prefix_lc}}_upload_retry_ms = 0;
{{#if cfg.motion_param}}static bool s_{{prefix_lc}}_motion = false;
static int64_t s_{{prefix_lc}}_last_move_ms = 0;
{{/if}}{{#if cfg.knock_param}}static bool s_{{prefix_lc}}_knock_armed = false;
static uint32_t s_{{prefix_lc}}_knock_calm = 0;
static int64_t s_{{prefix_lc}}_last_knock_ms = -{{prefix}}_IMU_KNOCK_REFRACTORY_MS;
{{/if}}
static esp_err_t {{prefix_lc}}_rd(uint8_t reg, uint8_t *buf, size_t len)
{
    return i2c_master_transmit_receive(s_{{prefix_lc}}_i2c_dev, &reg, 1, buf, len, 50);
}

static esp_err_t {{prefix_lc}}_wr(uint8_t reg, uint8_t val)
{
    uint8_t b[2] = { reg, val };
    return i2c_master_transmit(s_{{prefix_lc}}_i2c_dev, b, sizeof(b), 50);
}

/* Bosch's Sensor API (espressif2022/bmi270) does the configuration upload; it
 * reaches the part through these, over the same device handle. */
static struct bmi2_dev s_{{prefix_lc}}_bmi;

static BMI2_INTF_RETURN_TYPE {{prefix_lc}}_bmi_read(uint8_t reg, uint8_t *data, uint32_t len, void *intf_ptr)
{
    (void)intf_ptr;
    return {{prefix_lc}}_rd(reg, data, len) == ESP_OK ? BMI2_INTF_RET_SUCCESS : BMI2_E_COM_FAIL;
}

static BMI2_INTF_RETURN_TYPE {{prefix_lc}}_bmi_write(uint8_t reg, const uint8_t *data, uint32_t len, void *intf_ptr)
{
    (void)intf_ptr;
    uint8_t buf[{{prefix}}_IMU_RW_LEN + 1];
    if (len > {{prefix}}_IMU_RW_LEN) return BMI2_E_COM_FAIL;
    buf[0] = reg;
    memcpy(&buf[1], data, len);
    return i2c_master_transmit(s_{{prefix_lc}}_i2c_dev, buf, len + 1, 50) == ESP_OK ?
           BMI2_INTF_RET_SUCCESS : BMI2_E_COM_FAIL;
}

/* The API waits up to 20 ms for the upload to settle; yield for the long
 * waits rather than spin the poll task. One tick extra, because vTaskDelay(n)
 * can return up to a tick early. */
static void {{prefix_lc}}_bmi_delay_us(uint32_t period_us, void *intf_ptr)
{
    (void)intf_ptr;
    if (period_us >= 10000) {
        vTaskDelay(pdMS_TO_TICKS((period_us + 999) / 1000) + 1);
    } else {
        esp_rom_delay_us(period_us);
    }
}

/* Orientation from the gravity vector: whichever axis carries most of 1 g, and
 * its sign. Deliberately coarse — the point is "which way up is it",
 * not a quaternion. Returns the block.yml enum. */
static uint8_t {{prefix_lc}}_orientation(int32_t x_mg, int32_t y_mg, int32_t z_mg)
{
    int32_t ax = labs(x_mg), ay = labs(y_mg), az = labs(z_mg);
    /* 700 mg: comfortably past 45 degrees, so a tilted board reads as one
       orientation rather than flickering between two. */
    if (az > ay && az > ax && az > 700) return z_mg > 0 ? 1 : 2;
    if (ay > ax && ay > 700)            return y_mg > 0 ? 3 : 4;
    if (ax > 700)                       return x_mg > 0 ? 5 : 6;
    return 0;
}

/* Bosch's bmi270_init: soft reset, the 8 KB upload, then INTERNAL_STATUS.
 * Running it again after a power cycle is what the datasheet asks for, not a
 * second load. */
static bool {{prefix_lc}}_upload(void)
{
    s_{{prefix_lc}}_bmi.intf = BMI2_I2C_INTF;
    s_{{prefix_lc}}_bmi.read = {{prefix_lc}}_bmi_read;
    s_{{prefix_lc}}_bmi.write = {{prefix_lc}}_bmi_write;
    s_{{prefix_lc}}_bmi.delay_us = {{prefix_lc}}_bmi_delay_us;
    s_{{prefix_lc}}_bmi.read_write_len = {{prefix}}_IMU_RW_LEN;
    int8_t rslt = bmi270_init(&s_{{prefix_lc}}_bmi);
    if (rslt != BMI2_OK) {
        /* 250 ms, doubling, at most 4 s. */
        uint32_t shift = s_{{prefix_lc}}_upload_fails < 4 ? s_{{prefix_lc}}_upload_fails : 4;
        s_{{prefix_lc}}_upload_fails++;
        s_{{prefix_lc}}_upload_retry_ms = esp_timer_get_time() / 1000 + ((int64_t)250 << shift);
        if (!s_{{prefix_lc}}_init_warned) {
            ESP_LOGW(TAG, "{{prefix_lc}}: BMI270 configuration upload failed (rslt %d, status 0x%02x) — will retry, less often each time",
                     (int)rslt, (unsigned)s_{{prefix_lc}}_bmi.load_status);
            s_{{prefix_lc}}_init_warned = true;
        }
        return false;
    }
    s_{{prefix_lc}}_init_warned = false;
    s_{{prefix_lc}}_upload_fails = 0;
    s_{{prefix_lc}}_upload_retry_ms = 0;
    return true;
}

/* Probe + configure, on the poll task (it waits). True once the BMI270 answers
 * with its CHIP_ID, holds its configuration and +/-2 g. Run until it succeeds — a part whose rail
 * comes up late, or one bus glitch at boot, used to disable motion until the
 * next power cycle — and again after repeated failed or all-zero reads, since
 * a power-cycled part forgets its configuration.
 *
 * The upload soft-resets the part, so it runs only while INTERNAL_STATUS says
 * the part is NOT initialised. A part that is — the board's own device brought
 * it up (board_device), the chip kept power across a restart of ours, or it
 * is simply lying still at 0 g on a simulated bench — is never reset from
 * here; only the registers below are written again.
 *
 * Those writes still go to the part when the board owns it: gyro and
 * temperature off, +/-2 g, this block's data rate. A board that shares the
 * BMI270 with another reader (the gyro, another range) would see them change;
 * no board this block knows of does. */
static bool {{prefix_lc}}_bring_up(void)
{
    uint8_t id = 0;
    if ({{prefix_lc}}_rd({{prefix}}_IMU_REG_CHIP_ID, &id, 1) != ESP_OK ||
        id != {{prefix}}_IMU_CHIP_ID_VAL) {
        return false;
    }
    /* Without its configuration the part produces no samples, accelerometer
       included: the data registers stay 0 (datasheet §4.4). The upload is
       skipped while INTERNAL_STATUS says the part holds it. */
    uint8_t status = 0;
    if ({{prefix_lc}}_rd({{prefix}}_IMU_REG_INTERNAL_STATUS, &status, 1) == ESP_OK &&
        (status & 0x0F) == 0x01) {
        if (!s_{{prefix_lc}}_zero_warned) {
            ESP_LOGI(TAG, "{{prefix_lc}}: BMI270 already configured — no upload");
        }
    } else if (esp_timer_get_time() / 1000 < s_{{prefix_lc}}_upload_retry_ms) {
        return false;                       /* backing off after a failed upload */
    } else if (!{{prefix_lc}}_upload()) {
        return false;
    }
    /* Accelerometer on, gyro and temperature off: nothing here reads them, and
       leaving them off saves power. */
    /* Advanced power save OFF first. PWR_CONF resets to 0x03, and with
       adv_power_save set the part needs >= 450 us between register writes —
       the back-to-back ACC_CONF/ACC_RANGE pair below could drop the range
       write and leave the reset +/-8 g, against a 16384 LSB/g scale. */
    {{prefix_lc}}_wr({{prefix}}_IMU_REG_PWR_CONF, 0x00);
    esp_rom_delay_us(1000);
    {{prefix_lc}}_wr({{prefix}}_IMU_REG_PWR_CTRL, 0x04);
    /* 10 ms, not 5: pdMS_TO_TICKS() rounds DOWN, and under one tick it is 0. */
    vTaskDelay(pdMS_TO_TICKS(10));
    {{prefix_lc}}_wr({{prefix}}_IMU_REG_ACC_CONF, {{prefix}}_IMU_ACC_CONF);
    {{prefix_lc}}_wr({{prefix}}_IMU_REG_ACC_RANGE, 0x00);  /* +/-2 g */
    vTaskDelay(pdMS_TO_TICKS(10));
    /* Read the range back: every mg figure assumes +/-2 g, and a write that
       did not land would read as motion forever. */
    uint8_t range = 0xFF;
    if ({{prefix_lc}}_rd({{prefix}}_IMU_REG_ACC_RANGE, &range, 1) != ESP_OK || (range & 0x03) != 0x00) {
        /* Once until it succeeds: the poll retries this every period. */
        if (!s_{{prefix_lc}}_range_warned) {
            ESP_LOGW(TAG, "{{prefix_lc}}: BMI270 ACC_RANGE reads 0x%02x, not +/-2 g — will retry", range);
            s_{{prefix_lc}}_range_warned = true;
        }
        return false;
    }
    s_{{prefix_lc}}_range_warned = false;
    return true;
}

static uint32_t s_{{prefix_lc}}_fails = 0;

static void {{prefix_lc}}_poll_cb(void *arg)
{
    (void)arg;
    if (!s_{{prefix_lc}}_present) {
        if (!{{prefix_lc}}_bring_up()) {
            if (s_{{prefix_lc}}_fails++ == 0) {
                ESP_LOGW(TAG, "{{prefix_lc}}: no BMI270 at 0x%02x yet — retrying", {{prefix}}_IMU_ADDR);
            }
            return;
        }
        s_{{prefix_lc}}_present = true;
        s_{{prefix_lc}}_fails = 0;
{{#if cfg.knock_param}}        s_{{prefix_lc}}_knock_armed = false;
        s_{{prefix_lc}}_knock_calm = 0;
{{/if}}        if (!s_{{prefix_lc}}_zero_warned) {
            ESP_LOGI(TAG, "{{prefix_lc}}: BMI270 ready");
        }
    }

    uint8_t d[6] = {0};
    if ({{prefix_lc}}_rd({{prefix}}_IMU_REG_DATA_ACC, d, sizeof(d)) != ESP_OK) {
        /* Gone, or power-cycled and unconfigured: probe and configure again. */
        if (++s_{{prefix_lc}}_fails >= 3) {
            s_{{prefix_lc}}_present = false;
            s_{{prefix_lc}}_fails = 0;
            ESP_LOGW(TAG, "{{prefix_lc}}: BMI270 not answering — probing again");
        }
        return;
    }
    s_{{prefix_lc}}_fails = 0;
    int16_t x = (int16_t)((uint16_t)d[1] << 8 | d[0]);
    int16_t y = (int16_t)((uint16_t)d[3] << 8 | d[2]);
    int16_t z = (int16_t)((uint16_t)d[5] << 8 | d[4]);
    /* Exactly 0 on every axis is a part with no sample, never a reading: at
       rest gravity alone is 1 g. Judged as one it is a 1000 mg "movement" (or
       a knock). A part that keeps reading it lost its configuration (a
       brown-out that left the bus up) or had its accelerometer switched off,
       so bring it up again: bring_up uploads only if INTERNAL_STATUS says the
       configuration is gone, so a part that really reads 0 g (a simulated one
       set to x = y = z = 0) costs a few register writes, not a reset. */
    if (x == 0 && y == 0 && z == 0) {
        if (++s_{{prefix_lc}}_zero_reads >= 3) {
            s_{{prefix_lc}}_present = false;
            s_{{prefix_lc}}_zero_reads = 0;
            if (!s_{{prefix_lc}}_zero_warned) {
                ESP_LOGW(TAG, "{{prefix_lc}}: BMI270 reads no samples — configuring again");
                s_{{prefix_lc}}_zero_warned = true;
            }
        }
        return;
    }
    s_{{prefix_lc}}_zero_reads = 0;
    s_{{prefix_lc}}_zero_warned = false;

    int32_t x_mg = ((int32_t)x * 1000) / {{prefix}}_IMU_LSB_PER_G;
    int32_t y_mg = ((int32_t)y * 1000) / {{prefix}}_IMU_LSB_PER_G;
    int32_t z_mg = ((int32_t)z * 1000) / {{prefix}}_IMU_LSB_PER_G;

    /* Motion and knocks from the MAGNITUDE's deviation from 1 g, not from
     * per-axis deltas: a board sitting still reads ~1000 mg however it is
     * oriented, so this needs no reference sample and does not false-trigger
     * when someone simply turns the device around. */
    int64_t mag_sq = (int64_t)x_mg * x_mg + (int64_t)y_mg * y_mg + (int64_t)z_mg * z_mg;
    int64_t now_ms = esp_timer_get_time() / 1000;
    (void)mag_sq; (void)now_ms;   /* a product may bind neither motion nor knock */
{{#if cfg.motion_param}}
    {
        int64_t lo = (int64_t)(1000 - {{prefix}}_IMU_THRESH_MG) * (1000 - {{prefix}}_IMU_THRESH_MG);
        int64_t hi = (int64_t)(1000 + {{prefix}}_IMU_THRESH_MG) * (1000 + {{prefix}}_IMU_THRESH_MG);
        if (mag_sq < lo || mag_sq > hi) s_{{prefix_lc}}_last_move_ms = now_ms;
        bool moving = s_{{prefix_lc}}_last_move_ms != 0 &&
                      (now_ms - s_{{prefix_lc}}_last_move_ms) < {{prefix}}_IMU_HOLD_MS;
        if (moving != s_{{prefix_lc}}_motion) {
            s_{{prefix_lc}}_motion = moving;
            app_driver_param_val_t v = { .b = moving };
            app_driver_set_param({{cfg.motion_param}}, v, APP_DRIVER_SOURCE_LOCAL);
            ESP_LOGI(TAG, "{{prefix_lc}}: motion %s", moving ? "started" : "stopped");
        }
    }
{{/if}}{{#if cfg.knock_param}}
    {
        /* One event per impact: the first sample past the threshold fires,
           and the detector re-arms only after the board has settled back near
           1 g for a few samples and the refractory time has passed. Arming the
           same way at bring-up keeps a reading taken mid-reset from firing. */
        int32_t dev = labs((int32_t)lroundf(sqrtf((float)mag_sq)) - 1000);
        if (s_{{prefix_lc}}_knock_armed) {
            if (dev >= {{prefix}}_IMU_KNOCK_MG) {
                s_{{prefix_lc}}_knock_armed = false;
                s_{{prefix_lc}}_knock_calm = 0;
                s_{{prefix_lc}}_last_knock_ms = now_ms;
                app_driver_param_val_t kv = {};
                kv.u16 = (uint16_t)(dev > 65535 ? 65535 : dev);
                app_driver_fire_event({{cfg.knock_param}}, kv, APP_DRIVER_SOURCE_LOCAL);
                ESP_LOGI(TAG, "{{prefix_lc}}: knock (%d mg)", (int)dev);
            }
        } else if (dev < {{prefix}}_IMU_KNOCK_MG / 2 &&
                   now_ms - s_{{prefix_lc}}_last_knock_ms >= {{prefix}}_IMU_KNOCK_REFRACTORY_MS) {
            if (++s_{{prefix_lc}}_knock_calm >= {{prefix}}_IMU_KNOCK_CALM_SAMPLES) {
                s_{{prefix_lc}}_knock_armed = true;
            }
        } else {
            s_{{prefix_lc}}_knock_calm = 0;
        }
    }
{{/if}}{{#if cfg.orientation_param}}
    {
        static uint8_t last_or = 255;
        uint8_t o = {{prefix_lc}}_orientation(x_mg, y_mg, z_mg);
        if (o != last_or) {
            last_or = o;
            app_driver_param_val_t ov = { .u8 = o };
            app_driver_set_param({{cfg.orientation_param}}, ov, APP_DRIVER_SOURCE_LOCAL);
        }
    }
{{/if}}
}
