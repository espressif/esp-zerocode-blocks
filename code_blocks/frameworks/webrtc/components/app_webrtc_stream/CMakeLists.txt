# Dependencies declared in this component's idf_component.yml (app_webrtc,
# kvs_webrtc, kvs_signaling, media_stream, esp_webrtc_utils, app_common) are
# injected into this component's requirements by the component manager — the
# same mechanism the KVS examples' main/CMakeLists.txt relies on. Only IDF and
# in-repo components need naming here.
#
# This file is NOT rewritten by the generator. The matter/rainmaker/zigbee
# emitters DO replace their component's CMakeLists with a fixed single-source
# template when a product has device_type instances; genAppWebrtcStreamCpp
# deliberately does not, because that template would drop webrtc_stream_core.cpp
# and every KVS requirement below. What is written here is what the build uses.
#
# The sources:
#   webrtc_stream_core.cpp   hand-written engine (network, media, KVS bring-up)
#   zc_webrtc_config.cpp     the device's AWS identity, read from fctry; Wi-Fi
#   zc_webrtc_iot_creds.cpp  IoT certificate -> short-lived AWS credentials
#   zc_webrtc_console.cpp    webrtc-setup, webrtc-wifi, webrtc-status
#   app_webrtc_stream.cpp    GENERATED — hosts webrtc_* slot contributions
#
# Blocks that contribute slots needing extra headers add them via their own
# requires.cmake, e.g.
#   list(APPEND app_webrtc_stream_PRIV_REQUIRES espressif__esp_rainmaker)
idf_component_register(
    SRCS "app_webrtc_stream.cpp" "webrtc_stream_core.cpp"
         "zc_webrtc_config.cpp" "zc_webrtc_iot_creds.cpp" "zc_webrtc_console.cpp"
    INCLUDE_DIRS "include"
    REQUIRES nvs_flash esp_wifi esp_netif esp_event esp_timer mbedtls lwip esp_http_client
    PRIV_REQUIRES app_config app_console console app_vision
)

target_compile_definitions(${COMPONENT_LIB} PRIVATE -DESP_PLATFORM)

# KVS_SDK_PATH must already be exported in the environment, pointing at the SDK
# at its pin (KVS_SDK_REF in pins.env) — see frameworks/webrtc/block.yml.
# Nothing sets it here, and nothing can:
# the component manager expands ${KVS_SDK_PATH} in idf_component.yml while
# resolving dependencies inside project(), long before a component's own
# CMakeLists runs. If it is unset, resolution fails with an explicit
# "Environment variable KVS_SDK_PATH is not set" rather than anything subtle.
