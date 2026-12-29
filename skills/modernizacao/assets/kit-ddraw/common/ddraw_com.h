#pragma once

#include <ddraw.h>
#include <windows.h>

#include <cstdint>
#include <functional>

namespace mod {

using FrameSubmitCallback = std::function<void(
    const uint32_t* bgra,         // rows without gaps
    int width,
    int height)>;
using CooperativeHwndCallback = std::function<void(HWND hwnd)>;

struct DirectDrawCallbacks {
    FrameSubmitCallback onPresentFrame;
    CooperativeHwndCallback onCooperativeHwnd;
};

// Creates a COM IDirectDraw proxy (supporting QueryInterface to IDirectDraw2,
// surfaces with a palette or RGB565, as the display mode asks, Flip/Blt/BltFast/Lock/Unlock/GetDC/ReleaseDC/Clipper/Palette).
HRESULT create_ddraw_proxy(const DirectDrawCallbacks& callbacks, void** outDirectDraw);

// A surface wider than the picture in use (widescreen): a Blt that asks for all of it means these first columns. 0: all.
struct FullBlt { int surface = 0, shown = 0; };
inline FullBlt g_fullBlt;
inline int full_blt_width(int width) { return g_fullBlt.shown && width == g_fullBlt.surface ? g_fullBlt.shown : width; }

// Bits per point of the screen mode the game chose; before that, of a common Windows.
inline int g_displayBits = 32;

// For the owners of the points (host.h). The colors of the frame being shown, when it has a palette, and the points of a surface. Neither takes
// a lock: they are for the thread of the game, from inside onPresentFrame or from its own code.
inline uint32_t g_frameColors[256];
struct SurfacePoints { const uint8_t* at = nullptr; int pitch = 0, width = 0, height = 0; };
SurfacePoints surface_points(void* surface);
inline SurfacePoints g_framePoints;                      // of the frame being shown: one byte each with a palette, RGB565 without
inline uint32_t frame_color(uint16_t c) {                // of one of them, as it goes to the screen
    if (g_displayBits == 8) return g_frameColors[c & 255];
    const uint32_t red = c >> 11, green = (c >> 5) & 63, blue = c & 31;
    return 0xFF000000u | (red << 3 | red >> 2) << 16 | (green << 2 | green >> 4) << 8 | (blue << 3 | blue >> 2);
}

// Without a palette, the only pixel format the game sees: RGB565.
void fill_ddpixelformat(DDPIXELFORMAT& outPf);

} // namespace mod
