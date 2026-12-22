#define {{prefix}}_SERVO_GPIO     {{cfg.gpio}}
#define {{prefix}}_SERVO_CHANNEL  {{cfg.ledc_channel}}
#define {{prefix}}_SERVO_TIMER    {{cfg.ledc_timer}}
/* Position the servo is energized at from boot until the first param arrives.
 * Not the middle of travel — see block.yml for why. */
#define {{prefix}}_SERVO_REST_DEG {{cfg.rest_deg}}
/* The pulse at 0 and at 180 degrees, in microseconds. */
#define {{prefix}}_SERVO_MIN_PULSE_US {{cfg.min_pulse_us}}
#define {{prefix}}_SERVO_MAX_PULSE_US {{cfg.max_pulse_us}}
#if {{prefix}}_SERVO_MIN_PULSE_US >= {{prefix}}_SERVO_MAX_PULSE_US || {{prefix}}_SERVO_MAX_PULSE_US > 3000
#error "servo_pwm: min_pulse_us must be below max_pulse_us, and max_pulse_us at most 3000"
#endif
/* 50 Hz period = 20 ms = 16384 ticks (14-bit): the angle's pulse in
 * microseconds, then in ticks, rounded. */
#define {{prefix}}_SERVO_DUTY_FOR_DEG(deg) ((({{prefix}}_SERVO_MIN_PULSE_US + ((uint32_t)(deg) * ({{prefix}}_SERVO_MAX_PULSE_US - {{prefix}}_SERVO_MIN_PULSE_US)) / 180U) * 16384U + 10000U) / 20000U)
