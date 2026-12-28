{
    webhook_post_t *w = &s_{{prefix_lc}}_hook;
    w->url.id = "wh.{{prefix_lc}}";
    w->url.ns = "zc_webhook";
    w->url.key = "{{prefix_lc}}_url";
    w->body = s_{{prefix_lc}}_hook_body;
    w->content_type = "{{cfg.content_type}}";
    w->durable = {{cfg.durable}};
    w->is_bool = !strcmp("{{cfg.value_kind}}", "bool");
    webhook_post_init(w);
    app_driver_register_solution("{{prefix_lc}}_webhook", {{prefix_lc}}_hook_cb, NULL);
    service_client_add_command("{{prefix_lc}}-test", "POST to the webhook once, now", {{prefix_lc}}_hook_test);
}
