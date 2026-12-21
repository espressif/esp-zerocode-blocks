/* {{prefix_lc}}: the `zc` section of proto-ver, registered the way RainMaker
 * registers its own (`rmaker`, `rmaker_extra`): the phone reads it on connect,
 * before any session, and knows the product, the build and the pairing-code
 * tag. The capabilities are `key=value` strings; `tag` is left out when the
 * firmware runs on the random code. */
if (event_base == NETWORK_PROV_EVENT && event_id == NETWORK_PROV_INIT) {
    snprintf(s_{{prefix_lc}}_cap_product, sizeof(s_{{prefix_lc}}_cap_product), "product=%s", {{prefix_lc}}_product());
    snprintf(s_{{prefix_lc}}_cap_build, sizeof(s_{{prefix_lc}}_cap_build), "build=%s", s_{{prefix_lc}}_build);
    snprintf(s_{{prefix_lc}}_cap_tag, sizeof(s_{{prefix_lc}}_cap_tag), "tag=%s", s_{{prefix_lc}}_tag);
    const char *zc_caps[3] = { s_{{prefix_lc}}_cap_product, s_{{prefix_lc}}_cap_build, s_{{prefix_lc}}_cap_tag };
    size_t zc_n = s_{{prefix_lc}}_tag[0] ? 3 : 2;
    if (network_prov_mgr_set_app_info("zc", "1", zc_caps, zc_n) != ESP_OK) {
        ESP_LOGW(TAG, "{{prefix_lc}}: could not add the zc section to proto-ver");
    }
}
