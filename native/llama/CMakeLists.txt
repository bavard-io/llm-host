# Native llama engine for llm-host (spec 004 T005, research R3).
# Builds: llama.cpp (shared libs, one CPU backend per ISA variant, optional Vulkan), llama.cpp `common` (chat templates,
# JSON schema -> grammar; static, PIC), the classic shim (libllama_shim) and the GPU probe (lls_probe).
# When configured by cmake-js (CMAKE_JS_VERSION set) it also builds the N-API addon in addon/.
cmake_minimum_required(VERSION 3.16)
project(causerie_llama C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(LLAMA_DIR ${CMAKE_CURRENT_SOURCE_DIR}/vendor/llama.cpp)
if(NOT EXISTS ${LLAMA_DIR}/CMakeLists.txt)
    message(FATAL_ERROR "llama.cpp sources missing at ${LLAMA_DIR}; run scripts/build-native.sh (it fetches the pinned commit)")
endif()

# llama.cpp options (same choices as the classic build, plus `common` for chat templates and grammars).
set(BUILD_SHARED_LIBS ON)
set(LLAMA_BUILD_COMMON ON CACHE BOOL "" FORCE)
set(LLAMA_BUILD_SERVER OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TOOLS OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_APP OFF CACHE BOOL "" FORCE)
# constitution I: the engine never talks to the network; no TLS stack linked into it.
set(LLAMA_OPENSSL OFF CACHE BOOL "" FORCE)
# Packaged builds run on arbitrary hosts: one ggml CPU backend per ISA variant, picked at runtime.
set(GGML_NATIVE OFF CACHE BOOL "" FORCE)
set(GGML_BACKEND_DL ON CACHE BOOL "" FORCE)
set(GGML_CPU_ALL_VARIANTS ON CACHE BOOL "" FORCE)

# GPU: Vulkan on Linux/Windows, Metal on Apple; CAUSERIE_GPU=off gives a CPU-only build.
set(GGML_VULKAN_DEFAULT OFF)
if((UNIX AND NOT APPLE) OR WIN32)
    set(GGML_VULKAN_DEFAULT ON)
endif()
if(DEFINED ENV{CAUSERIE_GPU} AND "$ENV{CAUSERIE_GPU}" STREQUAL "off")
    set(GGML_VULKAN_DEFAULT OFF)
    set(GGML_METAL OFF CACHE BOOL "" FORCE)
endif()
set(GGML_VULKAN ${GGML_VULKAN_DEFAULT} CACHE BOOL "ggml: use Vulkan" FORCE)

if(UNIX AND NOT APPLE)
    set(CMAKE_BUILD_RPATH "$ORIGIN")
    set(CMAKE_INSTALL_RPATH "$ORIGIN")
endif()

add_subdirectory(${LLAMA_DIR} ${CMAKE_BINARY_DIR}/llama.cpp EXCLUDE_FROM_ALL)

# classic shim (copied unchanged, see shim/PROVENANCE.md)
add_library(llama_shim SHARED shim/llama_shim.c)
target_include_directories(llama_shim PUBLIC shim PRIVATE ${LLAMA_DIR}/include ${LLAMA_DIR}/ggml/include)
target_link_libraries(llama_shim PRIVATE llama)

# isolated GPU probe: a broken driver can only kill the probe, never the engine
add_executable(lls_probe shim/gpu_probe.c)
target_include_directories(lls_probe PRIVATE ${LLAMA_DIR}/ggml/include)
target_link_libraries(lls_probe PRIVATE ggml)

# `common` is only built when something links it; this target makes it part of the default build.
add_custom_target(llama_common_build ALL DEPENDS llama-common)
add_custom_target(llama_engine_libs ALL DEPENDS llama_shim lls_probe llama ggml ggml-base)

if(CMAKE_JS_VERSION AND EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/addon/CMakeLists.txt)
    add_subdirectory(addon)
endif()

if(APPLE)
    set_target_properties(llama_shim lls_probe PROPERTIES INSTALL_RPATH "@loader_path" BUILD_WITH_INSTALL_RPATH TRUE)
    foreach(t llama ggml ggml-base)
        if(TARGET ${t})
            set_target_properties(${t} PROPERTIES INSTALL_NAME_DIR "@rpath" INSTALL_RPATH "@loader_path")
        endif()
    endforeach()
elseif(UNIX)
    foreach(t llama_shim lls_probe llama ggml ggml-base)
        if(TARGET ${t})
            set_target_properties(${t} PROPERTIES BUILD_RPATH "$ORIGIN" INSTALL_RPATH "$ORIGIN")
        endif()
    endforeach()
endif()
