{
    /* SPI bus sized for one GSP partition region per transfer (the same
     * 40-line budget the LVGL slot uses). */
    spi_bus_config_t {{prefix_lc}}_bus = {};
    {{prefix_lc}}_bus.sclk_io_num = {{prefix}}_LCD_SCLK;
    {{prefix_lc}}_bus.mosi_io_num = {{prefix}}_LCD_MOSI;
    {{prefix_lc}}_bus.miso_io_num = -1;
    {{prefix_lc}}_bus.quadwp_io_num = -1;
    {{prefix_lc}}_bus.quadhd_io_num = -1;
    {{prefix_lc}}_bus.max_transfer_sz = {{prefix}}_LCD_HRES * 40 * sizeof(uint16_t);
    esp_err_t {{prefix_lc}}_bus_err = spi_bus_initialize((spi_host_device_t){{prefix}}_LCD_SPI_HOST,
                                                         &{{prefix_lc}}_bus, SPI_DMA_CH_AUTO);
    if ({{prefix_lc}}_bus_err == ESP_ERR_INVALID_STATE) {
        /* peripherals/spi_bus (another device on the same lines) brought the
         * host up first. Share it as configured there instead of aborting the
         * boot; the panel IO splits larger color transfers to the bus limit. */
        ESP_LOGW(TAG, "ST7789 {{prefix_lc}}: SPI host %d already initialized — sharing it as configured there",
                 {{prefix}}_LCD_SPI_HOST);
    } else {
        ESP_ERROR_CHECK({{prefix_lc}}_bus_err);
    }

    esp_lcd_panel_io_handle_t {{prefix_lc}}_io = NULL;
    esp_lcd_panel_io_spi_config_t {{prefix_lc}}_io_cfg = {};
    /* ESP-IDF 6 retyped esp_lcd's gpio fields from int to gpio_num_t, so a
       plain integer macro no longer converts implicitly in C++. */
    {{prefix_lc}}_io_cfg.dc_gpio_num = (gpio_num_t){{prefix}}_LCD_DC;
    {{prefix_lc}}_io_cfg.cs_gpio_num = (gpio_num_t){{prefix}}_LCD_CS;
    {{prefix_lc}}_io_cfg.pclk_hz = {{prefix}}_LCD_PCLK_HZ;
    {{prefix_lc}}_io_cfg.lcd_cmd_bits = 8;
    {{prefix_lc}}_io_cfg.lcd_param_bits = 8;
    {{prefix_lc}}_io_cfg.spi_mode = 0;
    {{prefix_lc}}_io_cfg.trans_queue_depth = 10;
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t){{prefix}}_LCD_SPI_HOST,
                                             &{{prefix_lc}}_io_cfg, &{{prefix_lc}}_io));

    esp_lcd_panel_handle_t {{prefix_lc}}_panel = NULL;
    esp_lcd_panel_dev_config_t {{prefix_lc}}_panel_cfg = {};
    {{prefix_lc}}_panel_cfg.reset_gpio_num = (gpio_num_t){{prefix}}_LCD_RST;
    {{prefix_lc}}_panel_cfg.rgb_ele_order = {{prefix}}_LCD_BGR ? LCD_RGB_ELEMENT_ORDER_BGR : LCD_RGB_ELEMENT_ORDER_RGB;
    {{prefix_lc}}_panel_cfg.bits_per_pixel = 16;
    ESP_ERROR_CHECK(esp_lcd_new_panel_st7789({{prefix_lc}}_io, &{{prefix_lc}}_panel_cfg,
                                             &{{prefix_lc}}_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_reset({{prefix_lc}}_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_init({{prefix_lc}}_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_invert_color({{prefix_lc}}_panel, {{prefix}}_LCD_INVERT != 0));
    ESP_ERROR_CHECK(esp_lcd_panel_set_gap({{prefix_lc}}_panel, {{prefix}}_LCD_X_GAP, {{prefix}}_LCD_Y_GAP));
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off({{prefix_lc}}_panel, true));

    /* #if, not if: a negative pin must not reach the shift below. */
#if {{prefix}}_LCD_BACKLIGHT >= 0
    {
        gpio_config_t {{prefix_lc}}_bl = {};
        {{prefix_lc}}_bl.pin_bit_mask = 1ULL << {{prefix}}_LCD_BACKLIGHT;
        {{prefix_lc}}_bl.mode = GPIO_MODE_OUTPUT;
        gpio_config(&{{prefix_lc}}_bl);
        gpio_set_level((gpio_num_t){{prefix}}_LCD_BACKLIGHT, 1);
    }
#endif

    /* Hand the panel to GSP: esp_display_present drives it from here, so the
     * block's job ends at the esp_lcd handles (the LVGL slot registers a port
     * instead). Same fields the board contributor fills (engine
     * boardPresentNodeInit). */
    s_target.hw.panel = {{prefix_lc}}_panel;
    s_target.hw.io = {{prefix_lc}}_io;
    s_target.hw.panel_type = ESP_DISPLAY_PRESENT_PANEL_IO;
    s_target.hw.input_pixel_format = ESP_DISPLAY_PRESENT_PIXEL_FORMAT_RGB565;
    s_target.hw.rotation = ESP_DISPLAY_PRESENT_ROTATE_0;
    s_target.hw.swap_bytes = true;
    s_target.hw.te_enabled = false;
    s_target.hw.te_sync = ESP_DISPLAY_PRESENT_TE_SYNC_DISABLED();
    s_target.fb.mode = ESP_DISPLAY_PRESENT_MODE_AUTO;
    s_have_panel = true;
    ESP_LOGI(TAG, "ST7789 {{prefix_lc}}: %dx%d on SPI%d (GSP)",
             {{prefix}}_LCD_HRES, {{prefix}}_LCD_VRES, {{prefix}}_LCD_SPI_HOST);
}
