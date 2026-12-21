# The engine writes app_rainmaker.cpp and keeps this file as it is: every
# RainMaker product's app_rainmaker compiles against these requirements.
idf_component_register(
    SRCS "app_rainmaker.cpp"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES espressif__esp_rainmaker espressif__rmaker_app_network espressif__network_provisioning esp_event nvs_flash esp_app_format app_driver app_config
)
