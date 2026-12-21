{
    /* zc params …: the console face of the phone page (behaviors/zc_params_console).
     * Zero-init + assign: newer IDF adds fields to esp_console_cmd_t. */
    esp_console_cmd_t {{prefix_lc}}_c = {};
    {{prefix_lc}}_c.command = "zc";
    {{prefix_lc}}_c.help = "Product params as JSON for the ZeroCode phone page: zc params get|set|watch <tag> ...";
    {{prefix_lc}}_c.func = &{{prefix_lc}}_cmd;
    esp_console_cmd_register(&{{prefix_lc}}_c);
    /* A marker that cannot be queued would leave every read on the console
     * task for good: go by the queue then, as if the marker had run. */
    if (esp_rmaker_work_queue_add_task({{prefix_lc}}_wq_mark, NULL) != ESP_OK) {
        s_{{prefix_lc}}_wq_live = true;
    }
}
