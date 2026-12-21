{
    /* The board manager mounted the card in app_main, before this runs. Say
     * what happened once, so "my files are missing" starts from a fact. */
    if ({{prefix_lc}}_ready()) {
        ESP_LOGI(TAG, "{{prefix_lc}}: SD card ready at %s", {{prefix}}_MOUNT_POINT);
    } else {
        ESP_LOGW(TAG, "{{prefix_lc}}: SD card not mounted at %s — no card, or it failed to mount",
                 {{prefix}}_MOUNT_POINT);
    }
{{#if cfg.console}}
    static const struct { const char *command; const char *help; esp_console_cmd_func_t func; } {{prefix_lc}}_cmds[] = {
        { "sd-info",  "SD card mount point and free space", &{{prefix_lc}}_info_cmd },
        { "sd-ls",    "sd-ls [dir] — list a directory on the SD card", &{{prefix_lc}}_ls_cmd },
        { "sd-cat",   "sd-cat <file> [bytes] — print the start of a file", &{{prefix_lc}}_cat_cmd },
        { "sd-mkdir", "sd-mkdir <dir> — create a directory (and its parents)", &{{prefix_lc}}_mkdir_cmd },
        { "sd-rm",    "sd-rm <path> --yes — remove a file or an empty directory", &{{prefix_lc}}_rm_cmd },
    };
    for (size_t i = 0; i < sizeof({{prefix_lc}}_cmds) / sizeof({{prefix_lc}}_cmds[0]); i++) {
        esp_console_cmd_t c = {};
        c.command = {{prefix_lc}}_cmds[i].command;
        c.help    = {{prefix_lc}}_cmds[i].help;
        c.func    = {{prefix_lc}}_cmds[i].func;
        esp_console_cmd_register(&c);
    }
{{/if}}
}
