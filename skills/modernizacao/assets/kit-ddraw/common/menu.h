#pragma once

#include "autosave.h"
#include "config.h"
#include "menu_theme.h"

#include <windows.h>

#include <cstdint>
#include <deque>
#include <string>
#include <utility>
#include <vector>

namespace mod {

// The settings menu: changes the configuration directly and draws itself with GDI.
class Menu {
public:
    enum Tab { General, Color, OldTv, Controls, Text, Sound, Play, Saves, History, TabCount };
    explicit Menu(Config& cfg) : m_cfg(cfg) {}

    bool is_open() const { return m_open; }
    void set_saved(bool saved) { m_saved = saved; }
    bool capturing_key() const { return m_captureCol >= 0 && m_captureCol < 2; }
    bool capturing_pad() const { return m_captureCol >= 2; }
    void toggle();
    void open_tab(int tab);
    int profile() const;                     // the ready-made one the settings match now, or -1
    HCURSOR pointer();                       // of the mouse over the menu, for WM_SETCURSOR
    void set_theme(MenuTheme theme) { m_look = std::move(theme); m_pointerZoom = 0; layout(); } // before it, or without it: the plain look
    // Window size, the largest window that fits the monitor, and window_dpi() (96: 100%). The menu grows with the picture and is
    // never smaller than Windows makes its own text, while it fits.
    void set_screen(int w, int h, int workW, int workH, int dpi = 96);
    void set_gamepad(bool connected, bool sony = false) { m_gamepad = connected; m_sony = sony; }

    struct Features { bool layers = false, text = false, history = false, speed = false, saves = false, smooth = false, sound = false, hdr = false, start = false; }; // what this game can do; the rest is not shown
    void set_features(const Features& f) { m_can = f; layout(); }

    void set_saves(std::vector<Autosave> saves) { m_saves = std::move(saves); layout(); } // the newest first
    const Autosave* take_chosen() { return m_chosen < 0 ? nullptr : &m_saves[std::exchange(m_chosen, -1)]; } // the one to load now, once

    // Each returns true when the configuration changed.
    bool on_key(uint16_t vk, bool shift, bool repeated = false); // repeated: by Windows, with the key still held
    bool on_nav(mod_common::PadNavEvent ev);
    bool on_pad_button(PadButton b);
    bool on_mouse_move(int x, int y, bool leftDown);
    bool on_mouse_button(uint16_t vk, int x, int y);
    bool on_wheel(int dir);                  // -1: up

    void said_by(const std::wstring& who);
    void said(const std::wstring& text);

    const std::vector<uint32_t>& render();   // BGRA, opaque text on a slightly transparent card
    const std::vector<uint32_t>& render_note(const std::wstring& s, SIZE& size); // one short line on a card of its own; the menu is closed
    RECT card() const { return m_card; }

private:
    bool has(int tab) const { return tab == Text ? m_can.text : tab == Sound ? m_can.sound : tab == Play ? m_can.speed : tab == Saves ? m_can.saves : tab == History ? m_can.history : true; }
    int row_count() const;
    bool is_reset(int row) const;            // the button of the colors and of the old TV
    void layout();
    bool step(int row, int dir);
    bool activate();
    bool clear_slot();
    bool bind_key(uint16_t vk);
    bool stranded() const;
    bool m_needed = false;                 // OK or Cancel would have no key: nothing changed
    bool set_slider(int row, int x);
    void set_tube();                         // the values the chosen tube comes with

    std::wstring label(int row) const;
    std::wstring value(int row) const;
    float* slider(int row, float& lo, float& hi) const;

    Config& m_cfg;
    bool m_open = false, m_gamepad = false, m_sony = false;
    Features m_can;
    int m_tab = General, m_row = 0, m_col = 0, m_captureCol = -1;
    int m_dpi = 96, m_w = 0, m_h = 0, m_workW = 1280, m_workH = 720;
    float m_scale = 1;
    MenuTheme m_look;
    HCURSOR m_pointer = nullptr;             // Windows frees it with the process
    float m_pointerZoom = 0;
    RECT m_card{}, m_close{}, m_tabs[TabCount]{};
    struct Row { RECT all{}, less{}, more{}, track{}, slots[4]{}; };
    std::vector<Row> m_rows;
    bool m_saved = true;                     // false: the last choice did not reach the file
    int m_takenFrom = -1;                    // the action that lost the key just chosen; its row, until the next choice
    struct Speech { std::wstring who, text; };
    std::deque<Speech> m_speeches;           // the newest last
    std::vector<Autosave> m_saves;
    int m_sure = -1, m_chosen = -1;          // the save asked for once, and twice
    std::vector<uint32_t> m_pixels;
};

} // namespace mod
