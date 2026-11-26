/**
 * ZeroCode AI - WebRTC Camera Framework — slot shell
 *
 * PLACEHOLDER. The generator replaces this file whenever a product composes
 * frameworks/webrtc (genAppWebrtcStreamCpp in engine/src/frameworks/webrtc.ts),
 * filling it with the `webrtc_*` slot contributions of the product's
 * blocks and handing them to the core as webrtc_stream_hooks_t.
 *
 * The engine itself lives in webrtc_stream_core.cpp and is never generated.
 */

#include "app_webrtc_stream.h"
#include "webrtc_stream_core.h"

esp_err_t app_webrtc_stream_init(void)
{
    return webrtc_stream_core_start(NULL);
}
