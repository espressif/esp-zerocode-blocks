static webhook_post_t s_{{prefix_lc}}_hook;
static const char s_{{prefix_lc}}_hook_body[] = R"zc_body({{cfg.body}})zc_body";

static esp_err_t {{prefix_lc}}_hook_send(app_driver_param_val_t v, bool test)
{
    const char *kind = "{{cfg.value_kind}}";
    int64_t n = !strcmp(kind, "bool") ? (int64_t)v.b
              : !strcmp(kind, "u8")   ? (int64_t)v.u8
              : !strcmp(kind, "u16")  ? (int64_t)v.u16
              : !strcmp(kind, "i16")  ? (int64_t)v.i16
                                      : (int64_t)v.u32;
    return webhook_post_send(&s_{{prefix_lc}}_hook, n, test);
}

static void {{prefix_lc}}_hook_cb(app_driver_param_id_t param_id, app_driver_param_val_t val,
                                  app_driver_handle_t source, void *ctx)
{
    (void)ctx;
    /* A value put back at boot is not something that just happened. */
    if (param_id != {{cfg.trigger_param}} || source == APP_DRIVER_SOURCE_RESTORE) return;
    {{prefix_lc}}_hook_send(val, false);
}

static int {{prefix_lc}}_hook_test(int argc, char **argv)
{
    (void)argc;
    app_driver_param_val_t v = {};
    app_driver_get_param({{cfg.trigger_param}}, &v);
    return service_url_test_wait(&s_{{prefix_lc}}_hook.url, argv[0], {{prefix_lc}}_hook_send(v, true));
}
