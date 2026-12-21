/* {{prefix_lc}}: the product's identity (behaviors/zc_identity). */
static char s_{{prefix_lc}}_build[17] = "";
static char s_{{prefix_lc}}_product[81] = "";
static char s_{{prefix_lc}}_pop[9] = "";
static char s_{{prefix_lc}}_tag[5] = "";
static char s_{{prefix_lc}}_cap_product[sizeof("product=") + 80];
static char s_{{prefix_lc}}_cap_build[sizeof("build=") + 16];
static char s_{{prefix_lc}}_cap_tag[sizeof("tag=") + 4];

/* The first 16 hex of the running image's ELF SHA-256: what the studio read
 * off the board at flash time, and the key the phone caches the interface by. */
static void {{prefix_lc}}_read_build(void)
{
    const esp_app_desc_t *desc = esp_app_get_description();
    for (int i = 0; i < 8; i++) {
        snprintf(&s_{{prefix_lc}}_build[i * 2], 3, "%02x", desc->app_elf_sha256[i]);
    }
}

/* The product the board was flashed for: the id the flash form wrote into
 * fctry, else the one this image was built with. An image a fork or a template
 * inherited is built under its parent's id; the form writes the fork's. */
static const char *{{prefix_lc}}_product(void)
{
    return s_{{prefix_lc}}_product[0] ? s_{{prefix_lc}}_product : APP_PRODUCT_ID;
}

/* Whether `s` is exactly `n` lowercase hex digits: the pairing code (8) and its tag (4) as the flash form mints them. */
static bool {{prefix_lc}}_is_hex(const char *s, size_t n)
{
    if (strlen(s) != n) return false;
    for (const char *p = s; *p; p++) {
        if (!((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'f'))) return false;
    }
    return true;
}

/* A product id as the platform makes them: letters, digits, '-', '_', '.'. */
static bool {{prefix_lc}}_is_product_id(const char *s)
{
    if (!s[0]) return false;
    for (const char *p = s; *p; p++) {
        char c = *p;
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.')) return false;
    }
    return true;
}

/* The product id, the pairing code and its tag the flash form wrote into fctry
 * (namespace zc_id), when it did: a board flashed without the form runs on
 * the built-in id and the random code, and advertises no tag. The tag is kept
 * only beside a pairing code this board will use: a phone that reads a tag
 * fetches the code recorded for it and sends it as the proof of possession,
 * and on a board running the random code every such try is a mismatch that
 * counts towards provisioning being stopped. */
static void {{prefix_lc}}_read_fctry(void)
{
    esp_err_t err = nvs_flash_init_partition("fctry");
    if (err != ESP_OK && err != ESP_ERR_NVS_NO_FREE_PAGES && err != ESP_ERR_NVS_NEW_VERSION_FOUND) {
        return;
    }
    nvs_handle_t h;
    if (nvs_open_from_partition("fctry", "zc_id", NVS_READONLY, &h) != ESP_OK) {
        return;
    }
    size_t len = sizeof(s_{{prefix_lc}}_product);
    if (nvs_get_str(h, "product", s_{{prefix_lc}}_product, &len) != ESP_OK) {
        s_{{prefix_lc}}_product[0] = '\0';
    }
    len = sizeof(s_{{prefix_lc}}_pop);
    if (nvs_get_str(h, "pop", s_{{prefix_lc}}_pop, &len) != ESP_OK) {
        s_{{prefix_lc}}_pop[0] = '\0';
    }
    len = sizeof(s_{{prefix_lc}}_tag);
    if (nvs_get_str(h, "tag", s_{{prefix_lc}}_tag, &len) != ESP_OK) {
        s_{{prefix_lc}}_tag[0] = '\0';
    }
    nvs_close(h);
    if (s_{{prefix_lc}}_product[0] && !{{prefix_lc}}_is_product_id(s_{{prefix_lc}}_product)) {
        ESP_LOGW(TAG, "{{prefix_lc}}: the product id in fctry is not one — using the built-in id");
        s_{{prefix_lc}}_product[0] = '\0';
    }
    if (s_{{prefix_lc}}_pop[0] && !{{prefix_lc}}_is_hex(s_{{prefix_lc}}_pop, 8)) {
        ESP_LOGW(TAG, "{{prefix_lc}}: the pairing code in fctry is not 8 hex digits — ignored");
        s_{{prefix_lc}}_pop[0] = '\0';
    }
    if (s_{{prefix_lc}}_tag[0] && (!s_{{prefix_lc}}_pop[0] || !{{prefix_lc}}_is_hex(s_{{prefix_lc}}_tag, 4))) {
        ESP_LOGW(TAG, "{{prefix_lc}}: no usable pairing code and tag in fctry — advertising no tag");
        s_{{prefix_lc}}_tag[0] = '\0';
    }
}
