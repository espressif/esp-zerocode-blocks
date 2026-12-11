# Keep this in step with the app_display CMakeLists the engine emits
# (engine/src/generator.ts). The engine overwrites app_display.cpp with the real
# implementation UNCONDITIONALLY but only rewrites this CMakeLists when the
# product has device types — so for a framework-only product THIS file is what
# the generated implementation is compiled against, and `app_driver app_config`
# alone cannot compile an LVGL panel.
#
# lvgl and esp_lvgl_port are MANAGED dependencies (see this block's
# idf_component.yml); named here in their component-manager form because that is
# what the component is actually called in the build.
# Two weights of the bundled Outfit typeface (OFL) ride in flash for
# app_display_font() / app_display_font_light(): ~75 KB each. The other
# weights under fonts/ serve scene mode (compiled by gspc) and stay out of a
# cards image. Guarded on the files being there, as the engine's copy is: an
# engine newer than this block may generate against a catalog that carries
# no fonts/, and then app_display_font() answers with LVGL's default font.
set(ZC_OUTFIT_FONTS "")
if(EXISTS "${CMAKE_CURRENT_LIST_DIR}/fonts/Outfit-Regular.ttf" AND EXISTS "${CMAKE_CURRENT_LIST_DIR}/fonts/Outfit-Light.ttf")
    set(ZC_OUTFIT_FONTS "fonts/Outfit-Regular.ttf" "fonts/Outfit-Light.ttf")
endif()
# Google's Material Symbols icons (Apache-2.0), outlined and filled, for
# app_display_icon_font() / app_display_icon_font_filled(): ~47 KB a style.
# Each style is its own source file, so a style no product code calls is never
# pulled out of this static library and its font never reaches flash. Guarded
# like the Outfit fonts, on a catalog that carries them.
set(ZC_ICON_SRCS "")
set(ZC_ICON_FONTS "")
if(EXISTS "${CMAKE_CURRENT_LIST_DIR}/fonts/MaterialSymbols-Outlined.ttf" AND EXISTS "${CMAKE_CURRENT_LIST_DIR}/fonts/MaterialSymbols-Filled.ttf" AND EXISTS "${CMAKE_CURRENT_LIST_DIR}/app_display_icons.cpp")
    set(ZC_ICON_SRCS "app_display_icons.cpp" "app_display_icons_filled.cpp")
    set(ZC_ICON_FONTS "fonts/MaterialSymbols-Outlined.ttf" "fonts/MaterialSymbols-Filled.ttf")
endif()
idf_component_register(
    SRCS "app_display.cpp" ${ZC_ICON_SRCS}
    INCLUDE_DIRS "include"
    PRIV_REQUIRES lvgl__lvgl espressif__esp_lvgl_port esp_lcd app_driver app_config
    EMBED_FILES ${ZC_OUTFIT_FONTS} ${ZC_ICON_FONTS}
)
if(ZC_OUTFIT_FONTS)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE ZC_OUTFIT_EMBEDDED=1)
endif()
