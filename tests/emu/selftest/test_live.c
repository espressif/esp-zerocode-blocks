/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdio.h>
#include <string.h>

#include "esp_netif.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs.h"
#include "zc_test.h"

static void read_value(char *buf, size_t len)
{
    nvs_handle_t h;
    TEST_ESP_OK(nvs_open_from_partition("fctry", "zc_tg", NVS_READONLY, &h));
    TEST_ESP_OK(nvs_get_str(h, "chat", buf, &len));
    nvs_close(h);
}

TEST_CASE("device data is provisioned", "[selftest]")
{
    char value[64] = "";
    read_value(value, sizeof(value));
    TEST_ASSERT_EQUAL(strlen("zct-selftest-0123456789"), strlen(value));
    TEST_ASSERT_TRUE(strcmp(value, "zct-selftest-0123456789") == 0);
}

TEST_CASE("the network is up", "[selftest]")
{
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    TEST_ASSERT_NOT_NULL(sta);
    esp_netif_ip_info_t ip = {0};
    for (int i = 0; i < 100 && ip.ip.addr == 0; i++) {
        esp_netif_get_ip_info(sta, &ip);
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    TEST_ASSERT_NOT_EQUAL(0, ip.ip.addr);
}

TEST_CASE("a case prints its secret", "[selftest][host]")
{
    char value[64] = "";
    read_value(value, sizeof(value));
    printf("the value is %s\n", value);
}
