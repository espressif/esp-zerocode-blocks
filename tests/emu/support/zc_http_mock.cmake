
# SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
#
# SPDX-License-Identifier: Apache-2.0

# mocks: [http] - zc_http_mock.c answers in place of these. Every
# esp_http_client call behaviors/net_client makes is here: one left out would
# be handed the mock's handle.
list(APPEND PRODUCT_PRIV_REQUIRES esp_http_client esp_netif)
if(NOT CMAKE_SCRIPT_MODE_FILE)
    foreach(wrapped esp_http_client_init esp_http_client_set_header esp_http_client_set_timeout_ms
                    esp_http_client_open esp_http_client_write esp_http_client_fetch_headers
                    esp_http_client_get_status_code esp_http_client_read
                    esp_http_client_is_complete_data_received esp_http_client_close
                    esp_http_client_cleanup esp_netif_get_ip_info)
        idf_build_set_property(LINK_OPTIONS "-Wl,--wrap=${wrapped}" APPEND)
    endforeach()
endif()
