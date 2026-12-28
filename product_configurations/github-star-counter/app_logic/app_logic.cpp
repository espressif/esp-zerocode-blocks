#include "app_logic.h"
#include "app_driver.h"
#include "zc_svc_github.h"
#include <esp_log.h>
#include <esp_timer.h>

static const char *TAG = "app_logic";

#define REPO_OWNER "espressif"
#define REPO_NAME  "esp-idf"
/* Unauthenticated GitHub allows 60 requests an hour per public IP address. */
#define POLL_US    (10LL * 60 * 1000 * 1000)

static void put(app_driver_param_id_t id, app_driver_param_val_t v)
{
    app_driver_set_param(id, v, APP_DRIVER_SOURCE_LOCAL);
}

static void on_repo(esp_err_t err, const zc_svc_github_repo_t *r, void *ctx)
{
    app_driver_param_val_t v = {};
    bool ok = err == ESP_OK && r->has_stars;
    if (ok) {
        v.u32 = r->stars;
        put(APP_DRIVER_PARAM_GITHUB_STARS, v);
    } else {
        ESP_LOGW(TAG, "%s/%s not read: %s (HTTP %d)", REPO_OWNER, REPO_NAME, esp_err_to_name(err), r->http_status);
    }
    v = {};
    v.b = ok;
    put(APP_DRIVER_PARAM_GITHUB_OK, v);
}

/* A read waiting behind an older one replaces it, so a slow network never
 * piles reads up. */
static void poll(void *arg)
{
    esp_err_t err = zc_svc_github_repo(REPO_OWNER, REPO_NAME, on_repo, NULL);
    if (err != ESP_OK) ESP_LOGW(TAG, "read not queued: %s", esp_err_to_name(err));
}

esp_err_t app_logic_init(void)
{
    const esp_timer_create_args_t t = { .callback = poll, .arg = NULL, .dispatch_method = ESP_TIMER_TASK, .name = "stars", .skip_unhandled_events = true };
    esp_timer_handle_t h;
    esp_err_t err = esp_timer_create(&t, &h);
    if (err == ESP_OK) err = esp_timer_start_periodic(h, POLL_US);
    if (err != ESP_OK) return err;
    poll(NULL);
    ESP_LOGI(TAG, "Star counter for %s/%s: get-stars at the console", REPO_OWNER, REPO_NAME);
    return ESP_OK;
}
