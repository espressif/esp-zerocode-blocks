#define {{prefix}}_W          {{cfg.width}}
#define {{prefix}}_H          {{cfg.height}}
#define {{prefix}}_PX_THRESH  {{cfg.pixel_threshold}}
#define {{prefix}}_AREA_PCT   {{cfg.area_threshold_pct}}
#define {{prefix}}_HOLD_MS    {{cfg.hold_ms}}
#define {{prefix}}_POLL_MS    {{cfg.poll_ms}}
#if {{prefix}}_POLL_MS <= 0
#error "behaviors/motion_frame_diff ({{prefix}}): poll_ms must be > 0"
#endif
/* The reference frame is width x height bytes of static DRAM. */
#if {{prefix}}_W < 8 || {{prefix}}_H < 8 || {{prefix}}_W * {{prefix}}_H > 320 * 240
#error "behaviors/motion_frame_diff ({{prefix}}): width x height must be from 8x8 to 320x240 pixels in all"
#endif
#if {{prefix}}_PX_THRESH < 1 || {{prefix}}_PX_THRESH > 254
#error "behaviors/motion_frame_diff ({{prefix}}): pixel_threshold must be 1..254"
#endif
#if {{prefix}}_AREA_PCT < 1 || {{prefix}}_AREA_PCT > 100
#error "behaviors/motion_frame_diff ({{prefix}}): area_threshold_pct must be 1..100"
#endif
#if {{prefix}}_HOLD_MS <= 0
#error "behaviors/motion_frame_diff ({{prefix}}): hold_ms must be > 0"
#endif
/* Frames a second the route asks for: 1000/poll_ms, 1..255. */
#define {{prefix}}_FPS ({{prefix}}_POLL_MS >= 1000 ? 1 : {{prefix}}_POLL_MS < 4 ? 255 : 1000 / {{prefix}}_POLL_MS)
#include "app_frame.h"
#ifdef __cplusplus
extern "C" {
#endif
/* The motion detector's side of the video stream it reads. */
esp_err_t {{prefix_lc}}_show(const app_frame_t *frame);
/* False while disarmed (enable_param false): the route then pulls nothing. */
bool {{prefix_lc}}_active(void);
#ifdef __cplusplus
}
#endif
