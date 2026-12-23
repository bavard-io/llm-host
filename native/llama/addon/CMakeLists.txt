# N-API addon over the llama shim (spec 004 T008). Configured only through cmake-js (see ../CMakeLists.txt), which provides
# CMAKE_JS_INC / CMAKE_JS_SRC / CMAKE_JS_LIB for the shell's Electron headers.
execute_process(
    COMMAND node -p "require('node-addon-api').include_dir"
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
    OUTPUT_VARIABLE NODE_ADDON_API_DIR
    OUTPUT_STRIP_TRAILING_WHITESPACE)

add_library(llama_addon SHARED src/addon.cc src/grammar.cc src/template.cc src/slots.cc src/generate.cc ${CMAKE_JS_SRC})
set_target_properties(llama_addon PROPERTIES PREFIX "" SUFFIX ".node")
target_include_directories(llama_addon PRIVATE ${CMAKE_JS_INC} ${NODE_ADDON_API_DIR})
target_compile_definitions(llama_addon PRIVATE NAPI_VERSION=8 NAPI_DISABLE_CPP_EXCEPTIONS NODE_ADDON_API_DISABLE_DEPRECATED)
target_link_libraries(llama_addon PRIVATE llama_shim llama-common ${CMAKE_JS_LIB})

if(MSVC AND CMAKE_JS_NODELIB_DEF AND CMAKE_JS_NODELIB_TARGET)
    execute_process(COMMAND ${CMAKE_AR} /def:${CMAKE_JS_NODELIB_DEF} /out:${CMAKE_JS_NODELIB_TARGET} ${CMAKE_STATIC_LINKER_FLAGS})
endif()
if(APPLE)
    set_target_properties(llama_addon PROPERTIES INSTALL_RPATH "@loader_path" BUILD_WITH_INSTALL_RPATH TRUE)
elseif(UNIX)
    set_target_properties(llama_addon PROPERTIES BUILD_RPATH "$ORIGIN" INSTALL_RPATH "$ORIGIN")
endif()
