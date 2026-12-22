static http_json_poll_t s_{{prefix_lc}}_poll;

static void {{prefix_lc}}_poll_publish(bool ok, int64_t value)
{
    app_driver_param_val_t v = {};
    if (ok) {
        v.{{cfg.value_kind}} = (decltype(v.{{cfg.value_kind}}))value;
        app_driver_set_param({{cfg.value_param}}, v, APP_DRIVER_SOURCE_LOCAL);
    }
{{#if cfg.status_param}}
    v = {};
    v.b = ok;
    app_driver_set_param({{cfg.status_param}}, v, APP_DRIVER_SOURCE_LOCAL);
{{/if}}
}

static void {{prefix_lc}}_poll_now(void *arg)
{
    (void)arg;
    if (http_json_poll_fetch(&s_{{prefix_lc}}_poll, false) != ESP_OK) {{prefix_lc}}_poll_publish(false, 0);
}

static int {{prefix_lc}}_poll_test(int argc, char **argv)
{
    (void)argc;
    return service_url_test_wait(&s_{{prefix_lc}}_poll.url, argv[0], http_json_poll_fetch(&s_{{prefix_lc}}_poll, true));
}
