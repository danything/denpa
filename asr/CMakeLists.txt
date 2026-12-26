# denpa-asr (音声を文字にする子プロセス)。組むのは Dockerfile の `asr` 段。
# HAAS_DIR は Haas-ASR の ondevice/gguf。ggml は、あちらの CMakeLists.txt が sha256 で固定して取得する
cmake_minimum_required(VERSION 3.18)
project(denpa-asr LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_subdirectory(${HAAS_DIR} haas EXCLUDE_FROM_ALL)

add_executable(denpa-asr
    main.cpp
    ${HAAS_DIR}/src/model.cpp
    ${HAAS_DIR}/src/mel.cpp
    ${HAAS_DIR}/src/encoder.cpp
    ${HAAS_DIR}/src/decoder.cpp
    ${HAAS_DIR}/src/boosting.cpp
    ${HAAS_DIR}/src/tokenizer.cpp
)
target_include_directories(denpa-asr PRIVATE ${HAAS_DIR}/src)
target_link_libraries(denpa-asr PRIVATE ggml)
target_compile_options(denpa-asr PRIVATE -Wall -Wextra)
