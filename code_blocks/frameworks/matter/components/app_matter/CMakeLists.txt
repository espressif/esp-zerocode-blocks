# Keep this in step with the app_matter CMakeLists the engine emits
# (engine/src/generator.ts). The engine overwrites both files for every Matter
# product; this copy is what an older engine, which rewrote the CMakeLists only
# for products with device types, compiles a framework-only product against.
#
# REQUIRES (not PRIV_REQUIRES): esp_matter types appear in this component's
# public header, so dependents need them on their include path too.
idf_component_register(
    SRCS "app_matter.cpp"
    INCLUDE_DIRS "include"
    REQUIRES espressif__esp_matter
    PRIV_REQUIRES app_driver app_config app_utils
)

# esp_matter rejects a cluster that lacks a mandatory feature (a thermostat with
# neither Heating nor Cooling) with assert(false) in ABORT_CLUSTER_CREATE. Matter
# builds define NDEBUG, which removes that assert and leaves the endpoint without
# the cluster, so compile that one file without NDEBUG.
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    idf_component_get_property(zc_matter_lib espressif__esp_matter COMPONENT_LIB)
    idf_component_get_property(zc_matter_dir espressif__esp_matter COMPONENT_DIR)
    set_source_files_properties(
        "${zc_matter_dir}/components/esp_matter/data_model/generated/esp_matter_data_model_utils.cpp"
        TARGET_DIRECTORY ${zc_matter_lib}
        PROPERTIES COMPILE_OPTIONS "-UNDEBUG")
endif()
