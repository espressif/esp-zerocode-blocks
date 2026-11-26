/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared between the webrtc framework's sources — not a public header.
 *
 * The device's AWS identity (device data, read from the fctry partition,
 * namespace "zc_webrtc") and the IoT credential exchange built on it. The
 * public API is in app_webrtc_stream.h; this is what the core and the console
 * reach into.
 */

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include <esp_err.h>

#define ZC_WEBRTC_TAG "app_webrtc_stream"

/* The flashed identity, read once at start. Strings are read under
 * zc_webrtc_cfg_lock(); the PEMs are NUL-terminated heap copies, NULL when not
 * flashed or not parseable. */
extern char   g_zc_webrtc_endpoint[128];
extern char   g_zc_webrtc_thing[128];
extern char   g_zc_webrtc_role_alias[128];
extern char   g_zc_webrtc_region[32];
extern char   g_zc_webrtc_channel[256];
extern char  *g_zc_webrtc_cert;
extern char  *g_zc_webrtc_key;

void zc_webrtc_cfg_lock(void);
void zc_webrtc_cfg_unlock(void);

/** Read the identity from fctry. Once, from webrtc_stream_core_start(). */
void zc_webrtc_config_init(void);

/** The channel the device joins: the stored one, else the thing name. Copied,
 *  so the caller holds no lock. */
void zc_webrtc_effective_channel(char *out, size_t len);

/** The region signaling uses: the stored one, else the one in the credential
 *  endpoint's host name, else CONFIG_AWS_DEFAULT_REGION. */
void zc_webrtc_effective_region(char *out, size_t len);

/** True while this framework brings Wi-Fi up itself (not NETWORK_EXTERNAL). */
bool zc_webrtc_owns_wifi(void);

/** The KVS credential callback backed by the flashed IoT certificate. The
 *  core installs it before the configure_signaling hook, so a block that
 *  supplies its own replaces it. */
int zc_webrtc_fetch_iot_credentials(uint64_t user_data,
                                    const char **pAccessKey, uint32_t *pAccessKeyLen,
                                    const char **pSecretKey, uint32_t *pSecretKeyLen,
                                    const char **pSessionToken, uint32_t *pSessionTokenLen,
                                    uint32_t *pExpiration);

/** The outcome of the last credential fetch, for webrtc-status. */
const char *zc_webrtc_last_fetch_result(void);

/** The last KVS event the core logged, for webrtc-status. */
const char *zc_webrtc_last_event(void);

/** Which identity signs in this boot — "not decided yet" until bring-up has
 *  run the product's signaling hooks; then the flashed certificate, or
 *  credentials a block supplied. */
const char *zc_webrtc_identity_source(void);
/** True once a block's credential callback replaced the flashed identity. */
bool zc_webrtc_identity_supplied(void);

void zc_webrtc_console_register(void);
