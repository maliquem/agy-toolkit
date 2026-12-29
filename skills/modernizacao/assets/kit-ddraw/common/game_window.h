// The window of the game: borderless full screen or a normal window, in real pixels whatever the text size of Windows.
#pragma once

#include "config.h"

#include <windows.h>

#include <algorithm>
#include <cstdlib>

namespace mod {

constexpr DWORD kWindowStyle = WS_OVERLAPPEDWINDOW | WS_VISIBLE;

template <typename Fn> Fn user32_function(const char* name) { return reinterpret_cast<Fn>(reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"user32.dll"), name))); }

struct RealPixels { // Windows 10 1607 and later; before it, Windows enlarges the window
    static inline const auto set = user32_function<void*(WINAPI*)(void*)>("SetThreadDpiAwarenessContext");
    RealPixels() : before(set ? set(reinterpret_cast<void*>(-4)) : nullptr) {}
    ~RealPixels() { if (before) set(before); }
    void* before;
};

// 96 is 100% in the settings of Windows. MOD_DPI (tests) stands for another setting.
inline int window_dpi(HWND hwnd) {
    static const auto of = user32_function<UINT(WINAPI*)(HWND)>("GetDpiForWindow");
    char test[8] = {};
    if (GetEnvironmentVariableA("MOD_DPI", test, sizeof(test))) return std::clamp(std::atoi(test), 96, 480);
    const int dpi = of && hwnd ? static_cast<int>(of(hwnd)) : 0;
    return dpi ? dpi : 96;
}

// The window of a new configuration: as large to the eye as 1280x720 at 100%. place_window keeps it inside the monitor.
inline void size_first_window(Config& cfg) {
    static const auto system = user32_function<UINT(WINAPI*)()>("GetDpiForSystem");
    const RealPixels real;
    const int dpi = std::max(96, system ? static_cast<int>(system()) : 96);
    cfg.windowW = 1280 * dpi / 96;
    cfg.windowH = 720 * dpi / 96;
}

// What title bar and borders add to the picture, on the monitor the window is on.
inline SIZE window_border(HWND hwnd) {
    static const auto dpi = user32_function<UINT(WINAPI*)(HWND)>("GetDpiForWindow");
    static const auto adjust = user32_function<BOOL(WINAPI*)(RECT*, DWORD, BOOL, DWORD, UINT)>("AdjustWindowRectExForDpi");
    RECT r{};
    if (dpi && adjust) adjust(&r, kWindowStyle, FALSE, 0, dpi(hwnd));
    else AdjustWindowRect(&r, kWindowStyle, FALSE);
    return {r.right - r.left, r.bottom - r.top};
}

inline MONITORINFO monitor_of(HWND hwnd) {
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mi);
    return mi;
}

// The largest picture a window can have on its monitor.
inline SIZE largest_window(HWND hwnd) {
    const RealPixels real;
    const RECT work = monitor_of(hwnd).rcWork;
    const SIZE border = window_border(hwnd);
    return {work.right - work.left - border.cx, work.bottom - work.top - border.cy};
}

inline void place_window(HWND hwnd, const Config& cfg) {
    const RealPixels real;
    const MONITORINFO mi = monitor_of(hwnd);
    RECT r = mi.rcMonitor;
    if (!cfg.fullscreen) {
        const RECT& w = mi.rcWork;
        const SIZE border = window_border(hwnd);
        const LONG cx = std::min<LONG>(cfg.windowW + border.cx, w.right - w.left), cy = std::min<LONG>(cfg.windowH + border.cy, w.bottom - w.top);
        r.left = w.left + (w.right - w.left - cx) / 2;
        r.top = w.top + (w.bottom - w.top - cy) / 2;
        r.right = r.left + cx;
        r.bottom = r.top + cy;
    }
    SetWindowLongW(hwnd, GWL_STYLE, static_cast<LONG>(cfg.fullscreen ? WS_POPUP | WS_VISIBLE : kWindowStyle));
    SetWindowPos(hwnd, HWND_TOP, r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
}

// Full screen follows the monitor: another resolution, another monitor, one that was turned off.
inline void follow_monitor(HWND hwnd, const Config& cfg) {
    if (!cfg.fullscreen || IsIconic(hwnd)) return;
    const RealPixels real;
    RECT now{};
    GetWindowRect(hwnd, &now);
    const RECT want = monitor_of(hwnd).rcMonitor;
    if (!EqualRect(&now, &want)) place_window(hwnd, cfg);
}

} // namespace mod
