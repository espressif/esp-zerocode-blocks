/* {{prefix_lc}}: the product's RainMaker params on the console (behaviors/zc_params_console).
 *
 * Two RainMaker functions without a public header: the set-params handler the
 * cloud's MQTT topic and local control call (so a write here runs the device's
 * write callbacks exactly as a phone's does), and the JSON of every param the
 * node reports. Both are global symbols of esp_rainmaker 1.x. */
extern "C" esp_err_t esp_rmaker_handle_set_params(char *data, size_t data_len, esp_rmaker_req_src_t src);
extern "C" char *esp_rmaker_get_node_params(void);

static TaskHandle_t s_{{prefix_lc}}_task = NULL;
static volatile bool s_{{prefix_lc}}_watch = false;
static volatile bool s_{{prefix_lc}}_rebase = false;

/* A request's tag, echoed in its answer so the caller can pair the two: 1-16 letters, digits, '-' or '_'. */
static bool {{prefix_lc}}_tag_ok(const char *tag)
{
    size_t n = strlen(tag);
    if (n == 0 || n > 16) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        char c = tag[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_')) {
            return false;
        }
    }
    return true;
}

/* A refusal is an answer like any other (the caller reads the ZC1 line), so the command itself succeeds:
 * a non-zero return would add the console's own "Command returned non-zero error code" line. */
static int {{prefix_lc}}_fail(const char *tag, const char *why)
{
    printf("ZC1 {\"tag\":\"%s\",\"ok\":false,\"error\":\"%s\"}\n", tag, why);
    return 0;
}

/* While watched: the params every 250 ms, printed whole when anything in them changed since the last look. */
static void {{prefix_lc}}_watch_task(void *arg)
{
    char *last = NULL;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(250));
        if (!s_{{prefix_lc}}_watch) {
            continue;
        }
        char *now = esp_rmaker_get_node_params();
        if (!now) {
            continue;
        }
        bool rebase = s_{{prefix_lc}}_rebase;
        s_{{prefix_lc}}_rebase = false;
        if (!rebase && last && strcmp(now, last) != 0) {
            printf("ZC1 {\"report\":%s}\n", now);
        }
        free(last);
        last = now;
    }
}

static int {{prefix_lc}}_cmd(int argc, char **argv)
{
    if (argc < 3 || strcmp(argv[1], "params") != 0) {
        printf("usage: zc params get <tag> | zc params set <tag> <json> | zc params watch <tag> on|off\n");
        return 1;
    }
    const char *verb = argv[2];
    const char *tag = argc > 3 ? argv[3] : "";
    if (!{{prefix_lc}}_tag_ok(tag)) {
        return {{prefix_lc}}_fail("", "bad tag");
    }
    if (strcmp(verb, "get") == 0) {
        char *params = esp_rmaker_get_node_params();
        if (!params) {
            return {{prefix_lc}}_fail(tag, "params unavailable");
        }
        printf("ZC1 {\"tag\":\"%s\",\"ok\":true,\"params\":%s}\n", tag, params);
        free(params);
        return 0;
    }
    if (strcmp(verb, "set") == 0) {
        if (argc != 5 || argv[4][0] != '{') {
            return {{prefix_lc}}_fail(tag, "set takes one JSON object");
        }
        if (esp_rmaker_handle_set_params(argv[4], strlen(argv[4]), ESP_RMAKER_REQ_SRC_LOCAL) != ESP_OK) {
            return {{prefix_lc}}_fail(tag, "not JSON");
        }
        printf("ZC1 {\"tag\":\"%s\",\"ok\":true}\n", tag);
        return 0;
    }
    if (strcmp(verb, "watch") == 0) {
        bool on = argc == 5 && strcmp(argv[4], "on") == 0;
        if (argc != 5 || (!on && strcmp(argv[4], "off") != 0)) {
            return {{prefix_lc}}_fail(tag, "watch takes on or off");
        }
        if (on && !s_{{prefix_lc}}_task && xTaskCreate({{prefix_lc}}_watch_task, "zc_params", 3072, NULL, tskIDLE_PRIORITY + 1, &s_{{prefix_lc}}_task) != pdPASS) {
            s_{{prefix_lc}}_task = NULL;
            return {{prefix_lc}}_fail(tag, "no memory");
        }
        s_{{prefix_lc}}_rebase = true;
        s_{{prefix_lc}}_watch = on;
        printf("ZC1 {\"tag\":\"%s\",\"ok\":true,\"watch\":%s}\n", tag, on ? "true" : "false");
        return 0;
    }
    return {{prefix_lc}}_fail(tag, "unknown verb");
}
