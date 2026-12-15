/* {{prefix_lc}}: the pairing code the flash form wrote is the proof of possession.
 * Without it the tag goes too: the zc section is added when provisioning
 * starts (NETWORK_PROV_INIT, inside app_network_start below), and a tag beside
 * a random code would send the owner's phone the wrong one. */
if (s_{{prefix_lc}}_pop[0]) {
    if (app_network_set_custom_pop(s_{{prefix_lc}}_pop) == ESP_OK) {
        zc_pop_type = POP_TYPE_CUSTOM;
    } else {
        ESP_LOGW(TAG, "{{prefix_lc}}: could not set the pairing code — using a random one");
        s_{{prefix_lc}}_tag[0] = '\0';
    }
}
