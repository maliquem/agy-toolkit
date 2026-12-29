#pragma once

#include <windows.h>

namespace mod {

// Replaces a named import in a loaded PE32 module's Import Address Table (IAT).
// Stores the previous function pointer in *outOriginal (if non-null).
bool patch_module_iat(
    HMODULE module,
    const char* dllName,
    const char* funcName,
    void* replacement,
    void** outOriginal);

} // namespace mod
