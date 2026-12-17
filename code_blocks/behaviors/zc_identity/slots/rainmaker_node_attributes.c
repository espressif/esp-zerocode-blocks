/* {{prefix_lc}}: who this node is, for the phone's device list (zc_product, zc_build). */
{{prefix_lc}}_read_build();
{{prefix_lc}}_read_fctry();
esp_rmaker_node_add_attribute(node, "zc_product", {{prefix_lc}}_product());
esp_rmaker_node_add_attribute(node, "zc_build", s_{{prefix_lc}}_build);
ESP_LOGI(TAG, "{{prefix_lc}}: product %s%s build %s%s", {{prefix_lc}}_product(),
         s_{{prefix_lc}}_product[0] ? " (from fctry)" : " (built in)", s_{{prefix_lc}}_build,
         s_{{prefix_lc}}_pop[0] ? " (pairing code from fctry)" : " (random pairing code)");
