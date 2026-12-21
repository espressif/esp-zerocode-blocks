{
    /* Panel supply, where the board switches it. The ESP-Mosaico v1.2 feeds
     * the AMOLED through a switch on GPIO60, active-low: without it the
     * controller answers every command and the glass stays dark (2026-12-07).
     * #if, not if: a negative pin must not reach the shift below. */
#if {{prefix}}_LCD_POWER >= 0
    {
        gpio_config_t {{prefix_lc}}_pwr = {};
        {{prefix_lc}}_pwr.pin_bit_mask = 1ULL << {{prefix}}_LCD_POWER;
        {{prefix_lc}}_pwr.mode = GPIO_MODE_OUTPUT;
        gpio_config(&{{prefix_lc}}_pwr);
        gpio_set_level((gpio_num_t){{prefix}}_LCD_POWER, {{prefix}}_LCD_POWER_ON);
        vTaskDelay(pdMS_TO_TICKS(20));
    }
#endif

    /* QSPI bus: four data lines, no D/C pin (commands ride the protocol).
     * Field-by-field instead of CO5300_PANEL_BUS_QSPI_CONFIG(): the macro's
     * designated-initializer order is C-legal but rejected by C++ (this file
     * compiles as C++). Values mirror the macro. */
    spi_bus_config_t {{prefix_lc}}_bus = {};
    {{prefix_lc}}_bus.sclk_io_num = {{prefix}}_LCD_SCLK;
    {{prefix_lc}}_bus.data0_io_num = {{prefix}}_LCD_D0;
    {{prefix_lc}}_bus.data1_io_num = {{prefix}}_LCD_D1;
    {{prefix_lc}}_bus.data2_io_num = {{prefix}}_LCD_D2;
    {{prefix_lc}}_bus.data3_io_num = {{prefix}}_LCD_D3;
    {{prefix_lc}}_bus.max_transfer_sz = {{prefix}}_LCD_HRES * 40 * sizeof(uint16_t);
    ESP_ERROR_CHECK(spi_bus_initialize((spi_host_device_t){{prefix}}_LCD_SPI_HOST,
                                       &{{prefix_lc}}_bus, SPI_DMA_CH_AUTO));

    /* Panel IO in quad mode: 32-bit command phase, 8-bit params, no D/C
     * (mirrors CO5300_PANEL_IO_QSPI_CONFIG). */
    esp_lcd_panel_io_handle_t {{prefix_lc}}_io = NULL;
    esp_lcd_panel_io_spi_config_t {{prefix_lc}}_io_cfg = {};
    /* gpio_num_t casts: IDF 6.x typed these fields (plain int before). */
    {{prefix_lc}}_io_cfg.cs_gpio_num = (gpio_num_t){{prefix}}_LCD_CS;
    {{prefix_lc}}_io_cfg.dc_gpio_num = GPIO_NUM_NC;
    {{prefix_lc}}_io_cfg.pclk_hz = {{prefix}}_LCD_PCLK_HZ;
    {{prefix_lc}}_io_cfg.lcd_cmd_bits = 32;
    {{prefix_lc}}_io_cfg.lcd_param_bits = 8;
    {{prefix_lc}}_io_cfg.spi_mode = 0;
    {{prefix_lc}}_io_cfg.trans_queue_depth = 10;
    {{prefix_lc}}_io_cfg.flags.quad_mode = 1;
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t){{prefix}}_LCD_SPI_HOST,
                                             &{{prefix_lc}}_io_cfg, &{{prefix_lc}}_io));

    co5300_vendor_config_t {{prefix_lc}}_vendor = {};
    {{prefix_lc}}_vendor.flags.use_qspi_interface = 1;

    esp_lcd_panel_handle_t {{prefix_lc}}_panel = NULL;
    esp_lcd_panel_dev_config_t {{prefix_lc}}_panel_cfg = {};
    {{prefix_lc}}_panel_cfg.reset_gpio_num = (gpio_num_t){{prefix}}_LCD_RST;
    {{prefix_lc}}_panel_cfg.rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB;
    {{prefix_lc}}_panel_cfg.bits_per_pixel = 16;
    {{prefix_lc}}_panel_cfg.vendor_config = &{{prefix_lc}}_vendor;
    ESP_ERROR_CHECK(esp_lcd_new_panel_co5300({{prefix_lc}}_io, &{{prefix_lc}}_panel_cfg,
                                             &{{prefix_lc}}_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_reset({{prefix_lc}}_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_init({{prefix_lc}}_panel));
    ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off({{prefix_lc}}_panel, true));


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
    ESP_LOGI(TAG, "CO5300 {{prefix_lc}}: %dx%d on QSPI host %d (GSP; 4-pixel render alignment from the engine)",
             {{prefix}}_LCD_HRES, {{prefix}}_LCD_VRES, {{prefix}}_LCD_SPI_HOST);
}
