/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Block tests, device side. A block's tests/test_*.c holds Unity cases that
 * call the block as product code would; the host runs one with the console
 * command `zc-test run "<case name>"` and reads Unity's result line.
 */
#pragma once

#include <unity.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Registers the `zc-test` console command. Called from app_logic_init(). */
void zc_test_start(void);

/**
 * Hands the host a value: one console line, `ZCT report <key>=<value>`, which
 * the host script reads back from the case's result. One line, so no newline
 * in the value. Never a credential: device output is kept as a CI artifact.
 */
void zc_test_report(const char *key, const char *fmt, ...) __attribute__((format(printf, 2, 3)));

#ifdef __cplusplus
}
#endif
