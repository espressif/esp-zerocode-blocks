{
    http_json_poll_t *p = &s_{{prefix_lc}}_poll;
    p->url.id = "jp.{{prefix_lc}}";
    p->url.ns = "zc_json_poll";
    p->url.key = "{{prefix_lc}}_url";
    p->json_path = "{{cfg.json_path}}";
    p->scale = {{cfg.scale}};
    p->min = std::numeric_limits<decltype(app_driver_param_val_t::{{cfg.value_kind}})>::min();
    p->max = std::numeric_limits<decltype(app_driver_param_val_t::{{cfg.value_kind}})>::max();
{{#if cfg.fixture}}
    p->fixture_body = R"zc_body({{cfg.fixture}})zc_body";
{{/if}}
    p->publish = {{prefix_lc}}_poll_publish;
    http_json_poll_init(p);
    const uint32_t interval_s = {{cfg.interval_s}};
    /* 10 s at least; and no more than fits in 32 bits of milliseconds, or the
     * period wraps to a short one and the address is read without a pause. */
    esp_err_t err = app_driver_poll_every({{prefix_lc}}_poll_now, NULL,
                                          (interval_s < 10 ? 10 : interval_s > 4000000 ? 4000000 : interval_s) * 1000);
    if (err != ESP_OK) ESP_LOGE(TAG, "{{prefix_lc}}: no timer (%s) - nothing is read", esp_err_to_name(err));
    service_client_add_command("{{prefix_lc}}-test", "Fetch the JSON value once, now", {{prefix_lc}}_poll_test);
}
