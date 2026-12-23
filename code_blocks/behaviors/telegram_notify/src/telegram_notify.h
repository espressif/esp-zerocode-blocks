/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* behaviors/telegram_notify's own init. The product's API is in app_config.h. */
#pragma once

#include <esp_err.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    int max_pending;   /* clamped to 1..32 */
    int max_retry_s;   /* clamped to 5..3600 */
    int poll_s;        /* clamped to 1..50 */
} telegram_notify_cfg_t;

esp_err_t telegram_notify_init(const telegram_notify_cfg_t *cfg);

#ifdef __cplusplus
}
#endif
