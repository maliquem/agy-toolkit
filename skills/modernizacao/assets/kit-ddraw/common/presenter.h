#pragma once

#include "config.h"
#include "hd_text.h"

#include <windows.h>

#include <cstdint>
#include <functional>
#include <mutex>
#include <vector>

namespace mod {

// Which part of the game's picture is on screen, and where.
struct Placement {
    float srcX = 0, srcW = 640;              // in the picture, 480 lines high
    float x = 0, y = 0, w = 640, h = 480;    // in the window
};
Placement place_picture(int frameW, int outW, int outH, bool whole = false); // whole: the same number of points of the window for each of its own, when one fits

// The size of the picture of a video of w x h points with the black around it that gives it this shape. A small one, as a logo, stays small.
SIZE film_size(int w, int h, float aspect);
bool hdr_on(HWND hwnd); // in Windows, for the monitor of this window. It takes some milliseconds
POINT to_picture(const Placement& p, int x, int y); // the point of the picture under a point of the window, which may be outside it

// Draws the game's picture with Direct3D 11: sharp pixels, the sides, the old-TV effect and the settings menu on top.
// Everything runs in the game's own thread, once per game frame.
class Presenter {
public:
    explicit Presenter(const Config& cfg) : m_cfg(cfg) {}

    bool init(HWND hwnd, int w, int h);      // hwnd null: draws to memory only (tests)
    void resize(int w, int h);
    // 480 lines. hidden: for each point of the picture, 1 where no text may be drawn.
    void submit(const uint32_t* bgra, int w, std::vector<hd::Overlay> texts = {}, const uint8_t* hidden = nullptr, bool show = true);
    float text_scale() const { return placement().h / 480; }
    // A sharper copy of parts of the 640x480 picture, drawn over it; on an old TV the lines and color dots go over it too. bgra stays the caller's
    // and must live as long as this; only the points inside dirty are read again. Call it before each submit() that wants the layer.
    void set_layer(const uint32_t* bgra, int w, int h, const RECT& dirty);
    // Who each point of the next submit() belongs to, one byte each, w points wide (as the picture) and 480 high: only then do the filters of
    // each layer work, and only on their own points, without a color of another owner in them. It is good for one submit(). scenery: the
    // scenery with nothing over it, if the game has it; it then stays smooth right up to the figures. With both filters at Same nothing is made.
    enum Owner : uint8_t { Figure, Scenery, Window }; // Figure: also whatever is not known for sure. It is never filtered
    bool wants_owners() const { return m_cfg.crt == Crt::Off && (m_cfg.textures != LayerFilter::Same || m_cfg.interfaceFilter != LayerFilter::Same); }
    void set_owners(const uint8_t* owner, int w, const uint32_t* scenery = nullptr);
    void set_menu(const std::vector<uint32_t>* bgra, int x, int y, int w, int h); // null closes it; stays the caller's
    // The screen has HDR on, now: only then does Config::hdr do something. Without it, the picture goes as it always did.
    void set_hdr_screen(bool on) { m_hdrScreen = on; }
    bool in_hdr() const { return m_hdr; }
    void draw(bool show = true);
    // For a game that draws in another thread than the one of its window: making or changing what the window shows sends messages to the window,
    // which may be waiting for whoever draws. So the window gets this message, once, and there remake() does it.
    void set_window(HWND window, UINT message) { m_window = window; m_message = message; }
    void remake();
    bool capture_hdr_for_tests(std::vector<uint8_t>& rgba); // what goes to the screen: 4 numbers of 16 bits for each point
    void lose_device_for_tests() { m_lost = true; }
    int failures() const { return m_failures; } // tries in a row, one each second, without a Direct3D device
    bool flips() const;                      // the window gets whole frames without a copy, as in Windows 10 and later
    bool capture(std::vector<uint8_t>& bgra, int& w, int& h); // always as without HDR
    // The same for another thread, without the game waiting: call the answer there, once. drawing: held by whoever draws. False: it failed.
    std::function<bool(std::vector<uint8_t>&)> copy(std::recursive_mutex& drawing);
    SIZE size() const { return {m_outW, m_outH}; }
    float aspect() const { return m_outH ? static_cast<float>(m_outW) / m_outH : 4 / 3.0f; } // of the window
    Placement placement() const { return place_picture(m_frameW, m_outW, m_outH, m_cfg.filter == Filter::Integer); }

private:
    struct Gpu;
    bool create_target();
    bool set_target(bool hdr);
    bool read(bool light, std::vector<uint8_t>& out); // light: as it goes to a screen in HDR
    bool ready();                            // false while there is no Direct3D device; asks for a new one now and then
    bool lost() const;
    bool may_remake();                       // here, in this thread. False: the window was asked to

    const Config& m_cfg;
    Gpu* m_gpu = nullptr;                    // never freed: releasing Direct3D while Windows unloads the DLL can hang
    HWND m_hwnd = nullptr;
    bool m_wanted = false, m_lost = false, m_hdrScreen = false, m_hdr = false;
    HWND m_window = nullptr;
    UINT m_message = 0;
    bool m_asked = false;
    ULONGLONG m_nextTry = 0;
    int m_failures = 0;
    int m_outW = 0, m_outH = 0, m_frameW = 640;
    std::vector<uint32_t> m_bgra;
    bool m_hidden = false;
    RECT m_menuRect{};
    const std::vector<uint32_t>* m_menu = nullptr;
    const uint32_t* m_layer = nullptr;
    int m_layerW = 0, m_layerH = 0;
    bool m_ownersNew = false, m_ownersOn = false, m_hasScenery = false;
    int m_ownersW = 0;
    bool m_layerNew = false, m_layerOn = false;
};

} // namespace mod
