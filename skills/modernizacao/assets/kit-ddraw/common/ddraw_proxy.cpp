#include "ddraw_com.h"
#include "hooks.h"

#include <unknwn.h>
#include <windows.h>

#include <mutex>
#include <string>

namespace {

HMODULE g_realDdraw = nullptr;
std::once_flag g_loadOnce;

using FnDirectDrawCreate = HRESULT(WINAPI*)(GUID*, void**, IUnknown*);
using FnDirectDrawCreateEx = HRESULT(WINAPI*)(GUID*, void**, REFIID, IUnknown*);
using FnDirectDrawEnumerateA = HRESULT(WINAPI*)(void*, void*);
using FnDirectDrawEnumerateW = HRESULT(WINAPI*)(void*, void*);

FnDirectDrawCreate g_pDirectDrawCreate = nullptr;
FnDirectDrawCreateEx g_pDirectDrawCreateEx = nullptr;
FnDirectDrawEnumerateA g_pDirectDrawEnumerateA = nullptr;
FnDirectDrawEnumerateW g_pDirectDrawEnumerateW = nullptr;

void load_real_ddraw() {
    std::call_once(g_loadOnce, [] {
        wchar_t sysDir[MAX_PATH] = {};
        const UINT len = GetSystemDirectoryW(sysDir, static_cast<UINT>(std::size(sysDir)));
        if (len == 0 || len >= std::size(sysDir)) return;

        std::wstring path(sysDir, len);
        if (!path.empty() && path.back() != L'\\') path.push_back(L'\\');
        path.append(L"ddraw.dll");

        g_realDdraw = LoadLibraryW(path.c_str());
        if (!g_realDdraw) return;

        g_pDirectDrawCreate = reinterpret_cast<FnDirectDrawCreate>(GetProcAddress(g_realDdraw, "DirectDrawCreate"));
        g_pDirectDrawCreateEx = reinterpret_cast<FnDirectDrawCreateEx>(GetProcAddress(g_realDdraw, "DirectDrawCreateEx"));
        g_pDirectDrawEnumerateA = reinterpret_cast<FnDirectDrawEnumerateA>(GetProcAddress(g_realDdraw, "DirectDrawEnumerateA"));
        g_pDirectDrawEnumerateW = reinterpret_cast<FnDirectDrawEnumerateW>(GetProcAddress(g_realDdraw, "DirectDrawEnumerateW"));
    });
}

} // namespace

extern "C" HRESULT WINAPI Proxy_DirectDrawCreate(GUID* lpGUID, void** lplpDD, IUnknown* pUnkOuter) {
    (void)lpGUID;
    if (pUnkOuter != nullptr) return CLASS_E_NOAGGREGATION;
    if (mod::is_host_process()) {
        return mod::create_ddraw_proxy(mod::get_ddraw_callbacks(), lplpDD);
    }
    load_real_ddraw();
    return g_pDirectDrawCreate ? g_pDirectDrawCreate(lpGUID, lplpDD, pUnkOuter) : E_FAIL;
}

extern "C" HRESULT WINAPI Proxy_DirectDrawCreateEx(GUID* lpGuid, void** lplpDD, REFIID iid, IUnknown* pUnkOuter) {
    if (pUnkOuter != nullptr) return CLASS_E_NOAGGREGATION;
    if (mod::is_host_process()) return E_NOINTERFACE;    // shortcut: DirectDraw 7 is not here; a game that asks for it (log: "DirectDrawCreateEx") needs IDirectDraw7 added to ddraw_com.cpp
    load_real_ddraw();
    return g_pDirectDrawCreateEx ? g_pDirectDrawCreateEx(lpGuid, lplpDD, iid, pUnkOuter) : E_FAIL;
}

extern "C" HRESULT WINAPI Proxy_DirectDrawEnumerateA(void* lpCallback, void* lpContext) {
    load_real_ddraw();
    return g_pDirectDrawEnumerateA ? g_pDirectDrawEnumerateA(lpCallback, lpContext) : E_FAIL;
}

extern "C" HRESULT WINAPI Proxy_DirectDrawEnumerateW(void* lpCallback, void* lpContext) {
    load_real_ddraw();
    return g_pDirectDrawEnumerateW ? g_pDirectDrawEnumerateW(lpCallback, lpContext) : E_FAIL;
}

BOOL WINAPI DllMain(HINSTANCE hinstDLL, DWORD fdwReason, LPVOID lpReserved) {
    (void)lpReserved;
    if (fdwReason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(hinstDLL);
        mod::install_runtime_hooks(hinstDLL);
    }
    return TRUE;
}
