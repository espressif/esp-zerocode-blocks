#include "app_logic.h"
#include "app_driver.h"
#include "zc_svc_discord.h"
#include <esp_log.h>

static const char *TAG = "app_logic";

static void on_sent(esp_err_t err, const zc_svc_discord_send_t *r, void *ctx)
{
    if (err == ESP_OK) ESP_LOGI(TAG, "posted to Discord (message %s)", r->id);
    else ESP_LOGW(TAG, "not posted: %s (HTTP %d)", esp_err_to_name(err), r->http_status);
}

/* A press is an event, so every one posts. The replay of the last press at
 * registration (APP_DRIVER_SOURCE_RESTORE) is not a press. */
static void on_param(app_driver_param_id_t id, app_driver_param_val_t val, app_driver_handle_t src, void *ctx)
{
    if (id != APP_DRIVER_PARAM_DOORBELL || src == APP_DRIVER_SOURCE_RESTORE) return;
    esp_err_t err = zc_svc_discord_send("Someone is at the door.");
    if (err != ESP_OK) ESP_LOGW(TAG, "doorbell: %s", esp_err_to_name(err));
}

esp_err_t app_logic_init(void)
{
    zc_svc_discord_on_send(on_sent, NULL);
    if (app_driver_register_solution("doorbell", on_param, NULL) == 0) return ESP_FAIL;
    ESP_LOGI(TAG, "Doorbell ready: set the webhook in device data or with svc-set discord webhook_url <url>");
    return ESP_OK;
}
