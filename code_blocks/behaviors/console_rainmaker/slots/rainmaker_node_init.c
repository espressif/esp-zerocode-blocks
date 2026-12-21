/* Register the RainMaker console commands. Runs inside app_rainmaker_init(),
 * before esp_rmaker_start() — registering ahead of the REPL is fine, as
 * esp_console_cmd_register() has no init precondition. */
{
    const esp_console_cmd_t {{prefix_lc}}_cmds[] = {
        {
            .command = "wifi-reset",
            .help = "Clear Wi-Fi credentials and reboot; keeps claim data and identity",
            .hint = NULL,
            .func = &{{prefix_lc}}_wifi_reset,
        },
        {
            .command = "get-node-id",
            .help = "Print the RainMaker node ID",
            .hint = NULL,
            .func = &{{prefix_lc}}_get_node_id,
        },
    };
    for (size_t i = 0; i < sizeof({{prefix_lc}}_cmds) / sizeof({{prefix_lc}}_cmds[0]); i++) {
        esp_err_t err = app_console_register_cmd(&{{prefix_lc}}_cmds[i]);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "Failed to register '%s': %s",
                     {{prefix_lc}}_cmds[i].command, esp_err_to_name(err));
        }
    }
    ESP_LOGI(TAG, "RainMaker console commands registered");
}
