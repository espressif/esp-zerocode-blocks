/* {{prefix}}: a {{cfg.width}}x{{cfg.height}} picture on the screen (behaviors/display_frame).
 * Hand it any frame (app_frame.h) from any task — it copies, converts and scales
 * what it needs before returning; ESP_ERR_INVALID_STATE until the screen is up.
 * Or name a video stream for it to read: cfg.input_video: CAMERA. */
#include "app_frame.h"
#define {{prefix}}_WIDTH  {{cfg.width}}
#define {{prefix}}_HEIGHT {{cfg.height}}
#ifdef __cplusplus
extern "C" {
#endif
esp_err_t {{prefix_lc}}_show(const app_frame_t *frame);
#ifdef __cplusplus
}
#endif
