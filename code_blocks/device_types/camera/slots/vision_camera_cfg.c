/* {{prefix_lc}}: what this product asks the camera to capture.
 *
 * Runs inside app_vision_init(), before any consumer opens a raw sink and before
 * the sensor is started — the only point at which the profile can still be
 * honoured, because the SDK's capture lifecycle is refcounted and
 * FIRST-WRITER-WINS: a later caller's geometry is discarded with a warning.
 *
 * A REQUEST, not a setting: size and fps are tried first and the sensor's
 * compiled-in modes decide (bitrate comes from the height).
 * zc_camera_get_active_resolution() is the truth once capture runs. */
{
    zc_camera_profile_t {{prefix_lc}}_profile = {};
    {{prefix_lc}}_profile.width        = {{prefix}}_WIDTH;
    {{prefix_lc}}_profile.height       = {{prefix}}_HEIGHT;
    {{prefix_lc}}_profile.fps          = {{prefix}}_FPS;
    {{prefix_lc}}_profile.bitrate_kbps = {{prefix}}_BITRATE_KBPS;
    zc_camera_set_profile(&{{prefix_lc}}_profile);
}
