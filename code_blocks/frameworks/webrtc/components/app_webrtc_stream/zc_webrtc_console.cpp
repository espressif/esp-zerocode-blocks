/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The serial console — the aws_iot framework's shape.
 *
 * The device's AWS identity is device data, written into fctry when the device
 * is flashed, so the console has no command for it: what is left is Wi-Fi and
 * a status. Every command is a thin wrapper over the public API
 * (zc_webrtc_config.cpp); reading a line is app_console's.
 */

#include "zc_webrtc_internal.h"
#include "app_webrtc_stream.h"

#include <stdio.h>
#include <string.h>

#include <esp_console.h>
#include <esp_err.h>
#include <esp_netif.h>
#include <esp_wifi.h>

#include "app_console.h"

#define SETUP_ANSWER_MS 120000   /* per question: a person may go and find a value */

static int wifi_cmd(int argc, char **argv)
{
    if (argc < 2) {
        printf("usage: webrtc-wifi <ssid> [password]\n");
        return 1;
    }
    esp_err_t err = app_webrtc_set_wifi(argv[1], argc > 2 ? argv[2] : "");
    if (err == ESP_ERR_NOT_SUPPORTED) {
        printf("another framework owns Wi-Fi in this product — onboard Wi-Fi through it\n");
        return 1;
    }
    if (err != ESP_OK) {
        printf("wifi not saved: %s\n", esp_err_to_name(err));
        return 1;
    }
    printf("wifi saved — connecting\n");
    return 0;
}

static void print_wifi(void)
{
    if (!zc_webrtc_owns_wifi()) {
        printf("wifi        : owned by another framework\n");
        return;
    }
    wifi_config_t cfg = {};
    bool have = esp_wifi_get_config(WIFI_IF_STA, &cfg) == ESP_OK && cfg.sta.ssid[0];
    esp_netif_ip_info_t ip = {};
    esp_netif_t *netif = esp_netif_get_default_netif();
    bool up = netif && esp_netif_get_ip_info(netif, &ip) == ESP_OK && ip.ip.addr != 0;
    printf("wifi        : %s%s\n", have ? (const char *)cfg.sta.ssid : "(unset)",
           up ? " (connected)" : " (not connected)");
}

/* What the flash was missing, as " endpoint thing …", or "" when complete. */
static void missing_fields(char *out, size_t len)
{
    zc_webrtc_cfg_lock();
    snprintf(out, len, "%s%s%s%s%s",
             g_zc_webrtc_endpoint[0] ? "" : " endpoint",
             g_zc_webrtc_thing[0] ? "" : " thing",
             g_zc_webrtc_role_alias[0] ? "" : " role_alias",
             g_zc_webrtc_cert ? "" : " certificate",
             g_zc_webrtc_key ? "" : " key");
    zc_webrtc_cfg_unlock();
}

static int status_cmd(int argc, char **argv)
{
    (void)argc; (void)argv;
    char channel[sizeof(g_zc_webrtc_channel)], region[sizeof(g_zc_webrtc_region)];
    zc_webrtc_effective_channel(channel, sizeof(channel));
    zc_webrtc_effective_region(region, sizeof(region));
    print_wifi();
    zc_webrtc_cfg_lock();
    printf("endpoint    : %s\n", g_zc_webrtc_endpoint[0] ? g_zc_webrtc_endpoint : "(not flashed)");
    printf("thing       : %s\n", g_zc_webrtc_thing[0] ? g_zc_webrtc_thing : "(not flashed)");
    printf("role alias  : %s\n", g_zc_webrtc_role_alias[0] ? g_zc_webrtc_role_alias : "(not flashed)");
    printf("region      : %s%s\n", region, g_zc_webrtc_region[0] ? "" : " (from the endpoint)");
    printf("channel     : %s%s\n", channel[0] ? channel : "(not flashed)", g_zc_webrtc_channel[0] ? "" : " (the thing name)");
    printf("certificate : %s\n", g_zc_webrtc_cert ? "flashed" : "(not flashed)");
    printf("private key : %s\n", g_zc_webrtc_key ? "flashed" : "(not flashed)");
    zc_webrtc_cfg_unlock();
    printf("identity    : %s\n", zc_webrtc_identity_source());
    if (!zc_webrtc_identity_supplied()) {
        printf("configured  : %s\n", app_webrtc_configured() ? "yes" : "no — reflash with the device data");
    }
    printf("credentials : %s\n", zc_webrtc_last_fetch_result());
    printf("streaming   : %s\n", zc_webrtc_last_event());
    return 0;
}

/* ── webrtc-setup: Wi-Fi, then whether the flash was complete ───────────── */

/* Ask one question; false when nobody answered. An over-long answer is re-asked
 * rather than stored truncated. */
static bool ask(const char *prompt, char *buf, size_t len, bool secret)
{
    for (;;) {
        esp_err_t err = app_console_read_line(prompt, buf, len, secret, SETUP_ANSWER_MS);
        if (err == ESP_OK) return true;
        if (err == ESP_ERR_INVALID_SIZE) {
            printf("  too long — at most %u characters\n", (unsigned)(len - 1));
            continue;
        }
        printf("webrtc-setup: no answer — stopped.\n");
        return false;
    }
}

static int setup_cmd(int argc, char **argv)
{
    (void)argc; (void)argv;
    if (zc_webrtc_owns_wifi()) {
        printf("webrtc-setup — Enter keeps the value in [brackets].\n");
        wifi_config_t cfg = {};
        esp_wifi_get_config(WIFI_IF_STA, &cfg);
        char ssid[33], pass[65], prompt[80];
        snprintf(prompt, sizeof(prompt), "Wi-Fi network (SSID) [%s]: ", (const char *)cfg.sta.ssid);
        if (!ask(prompt, ssid, sizeof(ssid), false)) return 1;
        if (ssid[0] != '\0') {
            if (!ask("Wi-Fi password: ", pass, sizeof(pass), true)) return 1;
            esp_err_t err = app_webrtc_set_wifi(ssid, pass);
            if (err == ESP_OK) printf("  wifi saved — connecting\n");
            else printf("  not saved: %s\n", esp_err_to_name(err));
        }
    } else {
        printf("Wi-Fi: owned by another framework here — onboard it through that one.\n");
    }

    char cur[sizeof(g_zc_webrtc_channel)];
    if (app_webrtc_configured()) {
        zc_webrtc_effective_channel(cur, sizeof(cur));
        printf("webrtc-setup: done — the flashed AWS IoT identity streams on channel \"%s\". "
               "webrtc-status shows progress.\n", cur);
    } else if (zc_webrtc_identity_supplied()) {
        printf("webrtc-setup: done — this camera signs in with credentials a block of the "
               "product supplies.\n");
    } else {
        missing_fields(cur, sizeof(cur));
        printf("webrtc-setup: the device was flashed without%s — reflash it with its device data.\n", cur);
    }
    return 0;
}

void zc_webrtc_console_register(void)
{
    /* Filled field-by-field: newer IDF adds members to esp_console_cmd_t and the
     * build runs with -Werror=missing-field-initializers. */
    const struct { const char *command; const char *help; esp_console_cmd_func_t func; } cmds[] = {
        { "webrtc-setup",  "Guided setup: Wi-Fi, then whether the flashed AWS identity is complete", &setup_cmd },
        { "webrtc-wifi",   "Set Wi-Fi: webrtc-wifi <ssid> [password]",                              &wifi_cmd },
        { "webrtc-status", "Show Wi-Fi, the flashed AWS identity, the last credential fetch and streaming state", &status_cmd },
    };
    for (const auto &c : cmds) {
        esp_console_cmd_t cmd = {};
        cmd.command = c.command;
        cmd.help = c.help;
        cmd.func = c.func;
        app_console_register_cmd(&cmd);
    }
}
