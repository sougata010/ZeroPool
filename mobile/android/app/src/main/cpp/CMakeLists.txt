cmake_minimum_required(VERSION 3.22.1)
project(filebin_jni C)

if(ANDROID_ABI STREQUAL "arm64-v8a")
    set(RUST_TARGET "aarch64-linux-android")
elseif(ANDROID_ABI STREQUAL "armeabi-v7a")
    set(RUST_TARGET "armv7-linux-androideabi")
else()
    message(FATAL_ERROR "Unsupported ANDROID_ABI: ${ANDROID_ABI}")
endif()

add_library(filebin_core STATIC IMPORTED)
set_target_properties(filebin_core PROPERTIES
    IMPORTED_LOCATION "${CMAKE_CURRENT_SOURCE_DIR}/../../../../../../core-rust/target/${RUST_TARGET}/release/libfilebin_core.a"
)

add_library(filebin_jni SHARED filebin_jni.c)
target_link_libraries(filebin_jni filebin_core log m dl)
target_link_options(filebin_jni PRIVATE "-Wl,-z,max-page-size=16384")
