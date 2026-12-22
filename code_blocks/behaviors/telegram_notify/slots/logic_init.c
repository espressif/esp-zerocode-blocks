{
    const telegram_notify_cfg_t cfg = { {{prefix}}_TG_MAX_PENDING, {{prefix}}_TG_MAX_RETRY_S, {{prefix}}_TG_POLL_S };
    telegram_notify_init(&cfg);
{{#if cfg.trigger_param}}
    app_driver_register_solution("{{prefix_lc}}_telegram", tg_trigger_cb, NULL);
{{/if}}
}
