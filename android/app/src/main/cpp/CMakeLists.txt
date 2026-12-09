# CamCue PGM 모니터 (NDI® 수신) 네이티브 라이브러리
# NDI_SDK_DIR = android/ndi-sdk (android/scripts/fetch-ndi-sdk.sh 로 받음)
cmake_minimum_required(VERSION 3.22.1)
project(camcuendi CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(ndi SHARED IMPORTED)
set_target_properties(ndi PROPERTIES IMPORTED_LOCATION "${NDI_SDK_DIR}/lib/${ANDROID_ABI}/libndi.so")

add_library(camcuendi SHARED ndi_jni.cpp)
target_include_directories(camcuendi PRIVATE "${NDI_SDK_DIR}/include")
target_compile_options(camcuendi PRIVATE -Wall -Wextra -Werror)
target_link_libraries(camcuendi ndi android log)
# 16KB 메모리 페이지 기기(안드로이드 15+) 대응: 정렬을 16KB 로 (NDI 의 arm64 라이브러리도 16KB 정렬)
target_link_options(camcuendi PRIVATE "-Wl,-z,max-page-size=16384")
