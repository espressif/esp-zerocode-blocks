#define {{prefix}}_IMU_PORT      {{cfg.i2c_port}}
#define {{prefix}}_IMU_ADDR      {{cfg.i2c_address}}
#define {{prefix}}_IMU_POLL_MS   {{cfg.poll_interval_ms}}
#define {{prefix}}_IMU_THRESH_MG {{cfg.motion_threshold_mg}}
#define {{prefix}}_IMU_HOLD_MS   {{cfg.motion_hold_ms}}
#define {{prefix}}_IMU_KNOCK_MG  {{cfg.knock_threshold_mg}}
#define {{prefix}}_IMU_KNOCK_POLL_MS {{cfg.knock_poll_ms}}
{{#if cfg.knock_param}}#define {{prefix}}_IMU_KNOCK 1
{{/if}}/* A knock lasts milliseconds, so knock detection reads faster than tilt
   and motion need to. */
#ifdef {{prefix}}_IMU_KNOCK
#define {{prefix}}_IMU_PERIOD_MS {{prefix}}_IMU_KNOCK_POLL_MS
/* 400 Hz, normal filter: the newest sample covers the last 2.5 ms. */
#define {{prefix}}_IMU_ACC_CONF  0xAA
#else
#define {{prefix}}_IMU_PERIOD_MS {{prefix}}_IMU_POLL_MS
/* 100 Hz, normal filter. Polling is slower on purpose. */
#define {{prefix}}_IMU_ACC_CONF  0xA8
#endif
/* A knock re-arms after this many samples back near 1 g, and no sooner than
   the refractory time: one impact rings for a few samples either side. */
#define {{prefix}}_IMU_KNOCK_CALM_SAMPLES 3
#define {{prefix}}_IMU_KNOCK_REFRACTORY_MS 300
/* BMI270 registers used here; the configuration upload goes through Bosch's
   API (driver_statics). */
#define {{prefix}}_IMU_REG_CHIP_ID 0x00
#define {{prefix}}_IMU_REG_INTERNAL_STATUS 0x21
#define {{prefix}}_IMU_REG_PWR_CONF 0x7C
#define {{prefix}}_IMU_REG_PWR_CTRL 0x7D
#define {{prefix}}_IMU_REG_ACC_CONF 0x40
#define {{prefix}}_IMU_REG_ACC_RANGE 0x41
#define {{prefix}}_IMU_REG_DATA_ACC 0x0C
#define {{prefix}}_IMU_CHIP_ID_VAL 0x24
/* +/-2 g range: 16384 LSB per g. Tilt and a shake do not need more. */
#define {{prefix}}_IMU_LSB_PER_G 16384
#define {{prefix}}_IMU_FREQ_HZ  {{cfg.i2c_freq_hz}}
/* Largest single I2C write the Bosch API makes; the 8 KB upload goes in chunks of it. */
#define {{prefix}}_IMU_RW_LEN 64
