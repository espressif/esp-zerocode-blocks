/* ── RainMaker console commands ──────────────────────────────────────────
 * Registered through app_console_register_cmd(), NOT esp_rmaker_console_init():
 * the latter stands up a second esp_console REPL and would fight base_firmware's
 * for stdin. */

static int {{prefix_lc}}_wifi_reset(int argc, char **argv)
{
    (void)argc; (void)argv;
    printf("Clearing Wi-Fi credentials in %ds, reboot %ds later...\n",
           {{cfg.reset_delay_seconds}}, {{cfg.reboot_delay_seconds}});
    /* Credentials only — claim data and user mapping survive, so the node keeps
     * its identity and does not need re-claiming. */
    return esp_rmaker_wifi_reset({{cfg.reset_delay_seconds}}, {{cfg.reboot_delay_seconds}}) == ESP_OK ? 0 : 1;
}

static int {{prefix_lc}}_get_node_id(int argc, char **argv)
{
    (void)argc; (void)argv;
    const char *node_id = esp_rmaker_get_node_id();
    /* NULL before claiming completes. */
    printf("Node ID: %s\n", node_id ? node_id : "(none yet — not claimed)");
    return 0;
}
