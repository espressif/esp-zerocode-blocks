/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include <stdlib.h>

#include "nvs.h"
#include "zc_test.h"

#define NS "zct_self"

TEST_CASE("a passing case passes", "[selftest]")
{
    TEST_ASSERT_EQUAL(4, 2 + 2);
}

TEST_CASE("a report reaches the host", "[selftest][host]")
{
    zc_test_report("answer", "%d", 42);
    zc_test_report("words", "%s and %s", "one", "two");
}

TEST_CASE("a failing case fails", "[selftest][host]")
{
    TEST_FAIL_MESSAGE("meant to fail");
}

TEST_CASE("a crashing case is seen", "[selftest][host]")
{
    abort();
}

TEST_CASE("a value is saved", "[selftest][host]")
{
    nvs_handle_t h;
    TEST_ESP_OK(nvs_open(NS, NVS_READWRITE, &h));
    TEST_ESP_OK(nvs_set_u32(h, "kept", 1234));
    TEST_ESP_OK(nvs_commit(h));
    nvs_close(h);
}

TEST_CASE("the saved value is there", "[selftest][host]")
{
    nvs_handle_t h;
    uint32_t kept = 0;
    TEST_ESP_OK(nvs_open(NS, NVS_READONLY, &h));
    TEST_ESP_OK(nvs_get_u32(h, "kept", &kept));
    nvs_close(h);
    TEST_ASSERT_EQUAL_UINT32(1234, kept);
}

TEST_CASE("nothing is saved on a fresh flash", "[selftest]")
{
    nvs_handle_t h;
    TEST_ASSERT_EQUAL(ESP_ERR_NVS_NOT_FOUND, nvs_open(NS, NVS_READONLY, &h));
}
