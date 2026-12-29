# The DLL of one game. Before it: OUTPUT (name of the DLL), DEF and SOURCES (its own files).
if(NOT WIN32 OR NOT CMAKE_SIZEOF_VOID_P EQUAL 4)
    message(FATAL_ERROR "Old games are 32-bit: build this with i686-w64-mingw32-g++")
endif()
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(COMMON ${CMAKE_CURRENT_LIST_DIR})
include_directories(src ${COMMON})
add_compile_definitions(NOMINMAX WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS)
add_compile_options(-Wall -Wextra -Wno-microsoft-exception-spec)

add_library(runtime SHARED ${SOURCES} ${DEF}
    ${COMMON}/host.cpp ${COMMON}/disc.cpp ${COMMON}/dinput_com.cpp ${COMMON}/ddraw_com.cpp ${COMMON}/presenter.cpp ${COMMON}/hd_text.cpp ${COMMON}/sound.cpp ${COMMON}/menu.cpp ${COMMON}/autosave.cpp
    ${COMMON}/config.cpp ${COMMON}/iat_hook.cpp ${COMMON}/png_writer.cpp ${COMMON}/input_mapper.cpp)
target_link_libraries(runtime PRIVATE d3d11 dxgi d3dcompiler user32 gdi32 usp10 advapi32 ole32 shell32 uuid windowscodecs)
target_link_options(runtime PRIVATE -static -static-libgcc -static-libstdc++)
set_target_properties(runtime PROPERTIES OUTPUT_NAME ${OUTPUT} PREFIX "")

# checks without the game: build/self_test.exe
add_executable(self_test ${COMMON}/tests/self_test.cpp ${COMMON}/ddraw_com.cpp ${COMMON}/disc.cpp ${COMMON}/autosave.cpp ${COMMON}/config.cpp ${COMMON}/input_mapper.cpp ${COMMON}/presenter.cpp ${COMMON}/hd_text.cpp ${COMMON}/sound.cpp ${COMMON}/iat_hook.cpp ${COMMON}/menu.cpp)
target_link_libraries(self_test PRIVATE d3d11 dxgi d3dcompiler user32 gdi32 usp10)
target_link_options(self_test PRIVATE -static)
