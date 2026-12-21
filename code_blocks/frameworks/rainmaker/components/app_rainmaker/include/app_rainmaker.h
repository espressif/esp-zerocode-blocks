/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ESP ZeroCode AI - RainMaker Protocol Solution
 *
 * BASE: No-op stub. Templates replace with real RainMaker implementation.
 */

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

esp_err_t app_rainmaker_init(void);

/** The provisioning payload the RainMaker phone app scans — the same text the
 *  node prints as its QR code — copied into `out`. True while the node waits to
 *  be provisioned or claimed; false once it has been (and before provisioning
 *  starts, and when `out` is too small). */
bool app_rainmaker_prov_payload(char *out, size_t len);

#ifdef __cplusplus
}
#endif
