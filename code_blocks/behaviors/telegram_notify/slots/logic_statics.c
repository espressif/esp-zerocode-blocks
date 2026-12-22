{{#if cfg.trigger_param}}
static void tg_trigger_cb(app_driver_param_id_t param_id, app_driver_param_val_t val,
                          app_driver_handle_t source, void *ctx)
{
    (void)source; (void)ctx;
    if (param_id != {{cfg.trigger_param}} || !val.b) return;
    telegram_notify_send({{prefix}}_TG_TRIGGER);
}
{{/if}}
