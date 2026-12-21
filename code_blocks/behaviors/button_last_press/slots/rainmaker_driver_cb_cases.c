if (param_id == {{cfg.trigger_param}} && s_{{prefix_lc}}_last_press) {
    /* Any change of the toggled param is a press. time() is the real clock
     * once the node is online (RainMaker's own SNTP), the epoch before. */
    esp_rmaker_param_update_and_report(s_{{prefix_lc}}_last_press, esp_rmaker_int((int)time(NULL)));
}
