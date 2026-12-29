/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "zc_test.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "app_console.h"
#include "unity_test_runner.h"

static int zc_test_cmd(int argc, char **argv)
{
    if (argc != 3 || strcmp(argv[1], "run") != 0) {
        printf("usage: zc-test run \"<case name>\"\n");
        return 1;
    }
    UNITY_BEGIN();
    unity_run_test_by_name(argv[2]);
    if (Unity.NumberOfTests == 0) {
        printf("ZCT unknown %s\n", argv[2]);
        return 1;
    }
    UNITY_END();
    return 0;
}

void zc_test_start(void)
{
    esp_console_cmd_t cmd = {};
    cmd.command = "zc-test";
    cmd.help = "Run one block test case: zc-test run \"<case name>\"";
    cmd.func = &zc_test_cmd;
    app_console_register_cmd(&cmd);
}

void zc_test_report(const char *key, const char *fmt, ...)
{
    /* One write, so another task's log line cannot land in the middle. */
    char value[192];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(value, sizeof(value), fmt, ap);
    va_end(ap);
    printf("ZCT report %s=%s\n", key, value);
}
