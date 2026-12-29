#include "menu.h"

#include "runtime_util.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <iterator>

namespace mod {
namespace {

using mod_common::PadNavEvent;

constexpr int kCardW = 920, kCardH = 640;     // at a window height of 720; everything grows with the window
constexpr SIZE kWindowSizes[] = {{960, 720}, {1280, 720}, {1440, 1080}, {1600, 900}, {1920, 1080}, {2560, 1440}, {3840, 2160}};

constexpr const wchar_t* kTabNames[] = {L"General", L"Colors", L"Old TV", L"Controls", L"Text", L"Sound", L"Game", L"Saves", L"Dialogue"};
constexpr const wchar_t* kGeneral[] = {
    L"Picture profile",
    L"Full screen (F11)",
    L"Window size",
    L"Enlarging the picture",
    L"Sides of the 4:3 picture",
    L"Gamepad: pointer speed",
    L"Gamepad: dead zone of the sticks",
    L"Scenery filter",
    L"Interface filter",
};
constexpr int kNewest = 1 << 20;               // row of the page of what was said: as far down as it goes
constexpr size_t kMaxSpeeches = 200, kLongSpeech = 500;
constexpr int kLayerRow = 7;
constexpr const wchar_t* kLayerValues[] = {L"Same as picture", L"Nearest", L"Sharp pixels", L"Bicubic", L"FSR 1", L"Bilinear"}; // LayerFilter
// Only what changes the picture of the game. A setting changed later leaves the others alone.
constexpr struct { const wchar_t* name; LayerFilter textures, interfaceFilter; bool hdText, smooth; } kProfiles[] = {
    {L"Original", LayerFilter::Same, LayerFilter::Same, false, false},
    {L"Recommended", LayerFilter::Sharp, LayerFilter::Same, true, true},
    {L"Maximum", LayerFilter::Fsr, LayerFilter::Fsr, true, true}, // the scenery and the interface only: the sprites have no filter of their own
};
constexpr const wchar_t* kColor[] = {
    L"Color correction",
    L"Brightness",
    L"Contrast",
    L"Saturation",
    L"Gamma",
    L"Temperature (cold \u2013 warm)",
    L"Reset this page",
    L"HDR output",
    L"White of the game in HDR",
};
constexpr int kHdrRow = 7;
// How each tube comes: dark lines, dots, glow, sharpness, curve, light. The first is the TV of a new Config.
constexpr float Config::* kTubeKeys[] = {&Config::scanlines, &Config::mask, &Config::bloom, &Config::sharpness, &Config::curvature, &Config::brightness};
constexpr struct { const wchar_t* name; float is[std::size(kTubeKeys)]; } kTubes[] = {
    {L"TV", {0.35f, 0.25f, 0.08f, 3.0f, 0.0f, 1.0f}},
    {L"PC monitor", {0.2f, 0.2f, 0.05f, 4.4f, 0.0f, 1.0f}},
    {L"Arcade", {0.55f, 0.3f, 0.15f, 3.0f, 0.032f, 1.15f}},
};
constexpr const wchar_t* kOldTv[] = {
    L"Effect",
    L"Dark lines",
    L"Color dots",
    L"Glow",
    L"Sharpness",
    L"Curved screen",
    L"Light of the tube",
    L"Reset this page",
};
constexpr const wchar_t* kText[] = {L"Text in high resolution", L"Size of the letters"};
constexpr const wchar_t* kSound[] = {L"Volume of the music", L"Volume of the effects", L"Behind other windows"};
constexpr const wchar_t* kPlay[] = {L"Fast forward, in battles and talks", L"Fast forward key", L"Smooth motion"};
constexpr const wchar_t* kAutosave = L"Automatic save when you change maps";
constexpr const wchar_t* kResetControls = L"Reset the controls";

std::wstring date(const FILETIME& when) {
    SYSTEMTIME utc{}, t{};
    wchar_t day[80] = {}, hour[80] = {};
    FileTimeToSystemTime(&when, &utc);
    SystemTimeToTzSpecificLocalTime(nullptr, &utc, &t);
    GetDateFormatEx(LOCALE_NAME_USER_DEFAULT, DATE_SHORTDATE, &t, nullptr, day, 80, nullptr);
    GetTimeFormatEx(LOCALE_NAME_USER_DEFAULT, TIME_NOSECONDS, &t, nullptr, hour, 80);
    return std::wstring(day) + L"   " + hour;
}

constexpr const wchar_t* kColumns[] = {L"Key 1", L"Key 2", L"Gamepad 1", L"Gamepad 2"};

struct KeyText { uint16_t vk; const wchar_t* text; };
constexpr KeyText kKeyNames[] = {
    {VK_LBUTTON, L"Left click"}, {VK_RBUTTON, L"Right click"}, {VK_MBUTTON, L"Middle click"},
    {VK_SPACE, L"Space"}, {VK_UP, L"Up"}, {VK_DOWN, L"Down"}, {VK_LEFT, L"Left"}, {VK_RIGHT, L"Right"},
    {VK_PRIOR, L"Page Up"}, {VK_NEXT, L"Page Down"},
};

struct PadText { PadButton button; const wchar_t* text; };
constexpr PadText kPadNames[] = {
    {PadButton::DPadUp, L"D-pad \u2191"}, {PadButton::DPadDown, L"D-pad \u2193"},
    {PadButton::DPadLeft, L"D-pad \u2190"}, {PadButton::DPadRight, L"D-pad \u2192"},
    {PadButton::LStickUp, L"Left stick \u2191"}, {PadButton::LStickDown, L"Left stick \u2193"},
    {PadButton::LStickLeft, L"Left stick \u2190"}, {PadButton::LStickRight, L"Left stick \u2192"},
    {PadButton::RStickUp, L"Right stick \u2191"}, {PadButton::RStickDown, L"Right stick \u2193"},
    {PadButton::RStickLeft, L"Right stick \u2190"}, {PadButton::RStickRight, L"Right stick \u2192"},
    {PadButton::Back, L"View / Back"}, {PadButton::Start, L"Menu / Start"},
    {PadButton::LThumb, L"LS (press)"}, {PadButton::RThumb, L"RS (press)"},
};

constexpr PadText kSonyNames[] = {
    {PadButton::A, L"Cross"}, {PadButton::B, L"Circle"}, {PadButton::X, L"Square"}, {PadButton::Y, L"Triangle"},
    {PadButton::LB, L"L1"}, {PadButton::RB, L"R1"}, {PadButton::LT, L"L2"}, {PadButton::RT, L"R2"},
    {PadButton::Back, L"Share / Create"}, {PadButton::Start, L"Options"},
    {PadButton::LThumb, L"L3"}, {PadButton::RThumb, L"R3"},
};

bool inside(const RECT& r, int x, int y) { return x >= r.left && x < r.right && y >= r.top && y < r.bottom; }

// One side of a frame in nine parts: for each point of the box, the two points of the picture around it.
struct Along { int a, b; float t; };
std::vector<Along> along(int box, int picture, int first, int last, float zoom, bool tile) {
    std::vector<Along> out(std::max(0, box));
    const float edge = std::min(zoom, box / std::max(1.0f, static_cast<float>(first + last))); // corners never overlap
    const int head = std::lround(first * edge), tail = std::lround(last * edge), middle = picture - first - last;
    for (int i = 0; i < box; ++i) {
        float at = (i + 0.5f) / edge;
        if (i >= box - tail) at = picture - (box - i - 0.5f) / edge;
        else if (i >= head) at = first + (tile ? std::fmod((i - head + 0.5f) / zoom, static_cast<float>(middle)) : (i - head + 0.5f) / (box - head - tail) * middle);
        at = std::clamp(at - 0.5f, 0.0f, picture - 1.0f);
        const int a = static_cast<int>(at);
        out[i] = {a, std::min(a + 1, picture - 1), at - a};
    }
    return out;
}

// Over what is there: colors in `points`, how much hides the game in `opaque`. Enlarged softly.
void draw_frame(uint32_t* points, uint8_t* opaque, int w, int h, const ThemeFrame& f, const RECT& r, float zoom) {
    const auto xs = along(r.right - r.left, f.picture.w, f.left, f.right, zoom, f.tile), ys = along(r.bottom - r.top, f.picture.h, f.top, f.bottom, zoom, f.tile);
    for (int y = std::max(0L, -r.top); y < static_cast<int>(ys.size()) && r.top + y < h; ++y) {
        const uint32_t *up = &f.picture.bgra[static_cast<size_t>(ys[y].a) * f.picture.w], *down = &f.picture.bgra[static_cast<size_t>(ys[y].b) * f.picture.w];
        for (int x = std::max(0L, -r.left); x < static_cast<int>(xs.size()) && r.left + x < w; ++x) {
            const Along& c = xs[x];
            float sum[4] = {};                       // multiplied by the transparency, so that hidden colors do not show at the edges
            for (const auto& [p, share] : {std::pair{up[c.a], (1 - c.t) * (1 - ys[y].t)}, std::pair{up[c.b], c.t * (1 - ys[y].t)}, std::pair{down[c.a], (1 - c.t) * ys[y].t}, std::pair{down[c.b], c.t * ys[y].t}}) {
                const float a = (p >> 24) / 255.0f * share;
                sum[3] += a;
                for (int k = 0; k < 3; ++k) sum[k] += (p >> (8 * k) & 255) * a;
            }
            if (sum[3] <= 0) continue;
            const size_t at = static_cast<size_t>(r.top + y) * w + r.left + x;
            const float before = opaque[at] / 255.0f * (1 - sum[3]), all = sum[3] + before;
            uint32_t mixed = 0;
            for (int k = 0; k < 3; ++k) mixed |= static_cast<uint32_t>(std::lround(std::min(255.0f, (sum[k] + (points[at] >> (8 * k) & 255) * before) / all))) << (8 * k);
            points[at] = mixed;
            opaque[at] = static_cast<uint8_t>(std::lround(std::min(1.0f, all) * 255));
        }
    }
}

} // namespace

int Menu::row_count() const {
    switch (m_tab) {
        case General: return m_can.layers ? static_cast<int>(std::size(kGeneral)) : kLayerRow;
        case Color: return m_can.hdr ? static_cast<int>(std::size(kColor)) : kHdrRow;
        case OldTv: return static_cast<int>(std::size(kOldTv));
        case Text: return static_cast<int>(std::size(kText));
        case Sound: return static_cast<int>(std::size(kSound));
        case Play: return static_cast<int>(std::size(kPlay)) - !m_can.smooth;
        case Saves: return 1 + static_cast<int>(m_saves.size());
        case History: return 1;
        default: return kActionCount + 1;
    }
}

bool Menu::is_reset(int row) const { return m_tab == Color ? row == kHdrRow - 1 : m_tab == OldTv && row == row_count() - 1; }

void Menu::toggle() {
    m_open = !m_open;
    m_captureCol = m_sure = -1;
    if (m_tab == History) m_row = kNewest;
    layout();
}

void Menu::open_tab(int tab) {
    m_tab = tab;
    m_row = tab == History ? kNewest : 0;
    m_col = 0;
    m_sure = -1;
    layout();
}

void Menu::said_by(const std::wstring& who) {
    if (!m_speeches.empty() && m_speeches.back().text.empty()) m_speeches.pop_back();
    m_speeches.push_back({who, L""});
    if (m_speeches.size() > kMaxSpeeches) m_speeches.pop_front();
}

void Menu::said(const std::wstring& text) {
    if (m_speeches.empty()) said_by(L"");
    if (m_speeches.back().text.size() > kLongSpeech && text == L" ") said_by(std::wstring(m_speeches.back().who)); // so that it always fits in the page
    std::wstring& s = m_speeches.back().text;
    for (const wchar_t c : text) if (c != L' ' || (!s.empty() && s.back() != L' ')) s += c;
}

void Menu::set_screen(int w, int h, int workW, int workH, int dpi) {
    m_dpi = dpi;
    m_w = w;
    m_h = h;
    m_workW = workW;
    m_workH = workH;
    layout();
}

void Menu::layout() {
    const RECT& in = m_look.inset;
    const float fits = 0.97f * std::min(m_h / static_cast<float>(kCardH + in.top + in.bottom), m_w / static_cast<float>(kCardW + in.left + in.right));
    m_scale = std::clamp(std::min(std::max(std::min(m_h / 720.0f, m_w / 960.0f), m_dpi / 96.0f), fits), 0.6f, 6.0f);
    const auto px = [&](float v) { return static_cast<int>(std::lround(v * m_scale)); };
    const auto box = [&](float x, float y, float w, float h) { return RECT{px(x + in.left), px(y + in.top), px(x + in.left + w), px(y + in.top + h)}; };
    const int w = px(static_cast<float>(kCardW + in.left + in.right)), h = px(static_cast<float>(kCardH + in.top + in.bottom));
    m_card = {(m_w - w) / 2, (m_h - h) / 2, (m_w - w) / 2 + w, (m_h - h) / 2 + h};
    m_close = box(kCardW - 24 - 34, 14, 34, 32);
    int tabs = 0, place = 0;
    for (int t = 0; t < TabCount; ++t) tabs += has(t);
    const float wide = std::min(142.0f, (kCardW - 48 + 6) / static_cast<float>(tabs));
    for (int t = 0; t < TabCount; ++t) m_tabs[t] = has(t) ? box(24 + place++ * wide, 60, wide - 6, 34) : RECT{};
    m_rows.assign(row_count(), {});
    m_row = m_tab == History ? m_row : std::min(m_row, row_count() - 1);
    if (m_tab == History) return;
    for (int i = 0; i < row_count(); ++i) {
        Row& r = m_rows[i];
        if (m_tab == Saves && i > 0) r.all = box(24, 164 + (i - 1) * 86.0f, kCardW - 48, 82);
        else if (m_tab == Controls) {
            if (i == kActionCount) { r.all = box(24, 566, 300, 28); continue; }
            r.all = box(24, 134 + i * 25.0f, kCardW - 48, 24);
            for (int c = 0; c < 4; ++c) r.slots[c] = box(kCardW - 24 - 4 + (c - 4) * 144.0f, 135 + i * 25.0f, 140, 22);
        } else {
            r.all = box(24, 112 + i * 50.0f, kCardW - 48, 44);
            r.less = box(500, 118 + i * 50.0f, 34, 32);
            r.more = box(kCardW - 24 - 8 - 34, 118 + i * 50.0f, 34, 32);
            r.track = box(544, 129 + i * 50.0f, 200, 10);
        }
    }
}

float* Menu::slider(int row, float& lo, float& hi) const {
    if (m_tab == Controls || m_tab == Play || m_tab == Saves || m_tab == History) return nullptr;
    const auto range = [&](float& v, float a, float b) { lo = a; hi = b; return &v; };
    if (m_tab == General) return row == 5 ? range(m_cfg.pointerSpeed, 0.2f, 2.2f) : row == 6 ? range(m_cfg.stickDeadzone, 0.04f, 0.44f) : nullptr;
    if (m_tab == Text) return row == 1 ? range(m_cfg.textSize, 0.8f, 1.1f) : nullptr;
    if (m_tab == Sound) return row == 0 ? range(m_cfg.musicVolume, 0, 1) : row == 1 ? range(m_cfg.effectsVolume, 0, 1) : nullptr;
    if (m_tab == Color) switch (row) {
        case 1: return range(m_cfg.light, 0.5f, 1.5f);
        case 2: return range(m_cfg.contrast, 0.5f, 1.5f);
        case 3: return range(m_cfg.saturation, 0, 2);
        case 4: return range(m_cfg.gamma, 0.5f, 1.5f);
        case 5: return range(m_cfg.warmth, -1, 1);
        case kHdrRow + 1: return range(m_cfg.hdrWhite, 80, 480);
        default: return nullptr;
    }
    switch (row) {
        case 1: return range(m_cfg.scanlines, 0, 1);
        case 2: return range(m_cfg.mask, 0, 1);
        case 3: return range(m_cfg.bloom, 0, 0.5f);
        case 4: return range(m_cfg.sharpness, 1, 5);
        case 5: return range(m_cfg.curvature, 0, 0.08f);
        case 6: return range(m_cfg.brightness, 0.8f, 1.4f);
        default: return nullptr;
    }
}

int Menu::profile() const {
    const Config fresh;
    const bool neutral = !m_cfg.color || (m_cfg.light == fresh.light && m_cfg.contrast == fresh.contrast && m_cfg.saturation == fresh.saturation && m_cfg.gamma == fresh.gamma && m_cfg.warmth == fresh.warmth);
    if (m_cfg.filter != fresh.filter || m_cfg.blurSides != fresh.blurSides || m_cfg.crt != fresh.crt || !neutral) return -1;
    for (const int i : {1, 0, 2}) { // what the game does not offer does not count; the one of a new configuration first
        const auto& p = kProfiles[i];
        if ((!m_can.layers || (m_cfg.textures == p.textures && m_cfg.interfaceFilter == p.interfaceFilter)) && (!m_can.text || m_cfg.hdText == p.hdText) && (!m_can.smooth || m_cfg.smooth == p.smooth)) return i;
    }
    return -1;
}

std::wstring Menu::label(int row) const {
    if (m_tab == General) return kGeneral[row];
    if (m_tab == Color) return kColor[row];
    if (m_tab == OldTv) return kOldTv[row];
    if (m_tab == Text) return kText[row];
    if (m_tab == Sound) return kSound[row];
    if (m_tab == Play) return kPlay[row];
    if (m_tab == Saves) return row == 0 ? kAutosave : m_saves[row - 1].place;
    return row == kActionCount ? kResetControls : utf8_to_wstring(kActions[row].label);
}

std::wstring Menu::value(int row) const {
    const auto on = [&](bool v) { return v ? L"On" : L"Off"; };
    if (m_tab == General) {
        if (row >= kLayerRow) return m_cfg.crt != Crt::Off ? L"Not with the old TV" : kLayerValues[static_cast<int>(row == kLayerRow ? m_cfg.textures : m_cfg.interfaceFilter)];
        switch (row) {
            case 0: return profile() < 0 ? L"Custom" : kProfiles[profile()].name;
            case 1: return on(m_cfg.fullscreen);
            case 2: return std::to_wstring(m_cfg.windowW) + L" x " + std::to_wstring(m_cfg.windowH);
            case 3: return m_cfg.filter == Filter::Sharp ? L"Sharp pixels" : m_cfg.filter == Filter::Nearest ? L"Nearest" : L"Integer scale";
            case 4: return m_cfg.blurSides ? L"Blurred picture" : L"Black";
            default: return std::to_wstring(std::lround((row == 5 ? m_cfg.pointerSpeed : m_cfg.stickDeadzone) * 100)) + L"%";
        }
    }
    if (m_tab == Color && (row == 0 || row == kHdrRow)) return on(row ? m_cfg.hdr : m_cfg.color);
    if (m_tab == Text) return row == 0 ? on(m_cfg.hdText) : std::to_wstring(std::lround(m_cfg.textSize * 100)) + L"%";
    if (m_tab == Sound && row == 2) return m_cfg.soundBehind ? L"Still heard" : L"Silent";
    if (m_tab == Saves) return row == 0 ? on(m_cfg.autosave) : m_sure == row ? L"Again to load it" : L"Load";
    if (m_tab == Play) return row == 0 ? std::to_wstring(m_cfg.fastSpeed) + L"x" : row == 2 ? on(m_cfg.smooth) : m_cfg.fastHold ? L"While held" : L"On and off";
    if (m_tab == OldTv && row == 0) return m_cfg.crt == Crt::Off ? on(false) : kTubes[static_cast<int>(m_cfg.crt) - 1].name;
    float lo = 0, hi = 1;
    const float* v = slider(row, lo, hi);
    if (!v) return L"";
    if (v == &m_cfg.hdrWhite) return std::to_wstring(std::lround(*v)) + L" nits";
    if (v == &m_cfg.warmth) return (*v > 0.005f ? L"+" : L"") + std::to_wstring(std::lround(*v * 100));
    return std::to_wstring(std::lround((m_tab == Color || v == &m_cfg.brightness ? *v : (*v - lo) / (hi - lo)) * 100)) + L"%";
}

void Menu::set_tube() {
    if (m_cfg.crt == Crt::Off) return;
    for (size_t i = 0; i < std::size(kTubeKeys); ++i) m_cfg.*kTubeKeys[i] = kTubes[static_cast<int>(m_cfg.crt) - 1].is[i];
}

bool Menu::step(int row, int dir) {
    float lo = 0, hi = 1;
    if (float* v = slider(row, lo, hi)) {
        const float before = *v;
        *v = std::clamp(std::round((*v - lo) / (hi - lo) * 20 + dir) / 20 * (hi - lo) + lo, lo, hi);
        return *v != before;
    }
    if (m_tab == OldTv) {
        if (row != 0) return false;
        m_cfg.crt = static_cast<Crt>((static_cast<int>(m_cfg.crt) + dir + 4) % 4);
        const auto as_it_comes = [&](const auto& tube) {
            for (size_t i = 0; i < std::size(kTubeKeys); ++i) if (std::abs(m_cfg.*kTubeKeys[i] - tube.is[i]) > 0.001f) return false;
            return true;
        };
        if (std::any_of(std::begin(kTubes), std::end(kTubes), as_it_comes)) set_tube(); // what somebody changed stays
        return true;
    }
    if (m_tab == Color) {
        if (row != 0 && row != kHdrRow) return false;
        bool& what = row ? m_cfg.hdr : m_cfg.color;
        what = !what;
        return true;
    }
    if (m_tab == Text) return m_cfg.hdText = !m_cfg.hdText, true;
    if (m_tab == Sound) return m_cfg.soundBehind = !m_cfg.soundBehind, true;
    if (m_tab == Saves) {
        if (row == 0) m_cfg.autosave = !m_cfg.autosave;
        return row == 0;
    }
    if (m_tab == Play) {
        if (row == 0) m_cfg.fastSpeed = 5 - m_cfg.fastSpeed;
        else if (row == 2) m_cfg.smooth = !m_cfg.smooth;
        else m_cfg.fastHold = !m_cfg.fastHold;
        return true;
    }
    if (m_tab != General) return false;
    if (row >= kLayerRow) {
        if (m_cfg.crt != Crt::Off) return false;
        LayerFilter& f = row == kLayerRow ? m_cfg.textures : m_cfg.interfaceFilter;
        const int n = row == kLayerRow ? 6 : 5;      // letters and frames of windows turn to mist with Bilinear
        f = static_cast<LayerFilter>((static_cast<int>(f) + dir + n) % n);
        return true;
    }
    switch (row) {
        case 0: {
            constexpr int n = static_cast<int>(std::size(kProfiles));
            const int now = profile();
            const auto& p = kProfiles[now < 0 ? (dir > 0 ? 1 : 0) : (now + dir + n) % n];
            const Config fresh;
            m_cfg.filter = fresh.filter; m_cfg.blurSides = fresh.blurSides; m_cfg.crt = fresh.crt; m_cfg.color = false;
            m_cfg.textures = p.textures; m_cfg.interfaceFilter = p.interfaceFilter; m_cfg.hdText = p.hdText;
            if (m_can.smooth) m_cfg.smooth = p.smooth;
            break;
        }
        case 1: m_cfg.fullscreen = !m_cfg.fullscreen; break;
        case 2: {
            std::vector<SIZE> fit;
            for (const SIZE& s : kWindowSizes) if (s.cx <= m_workW && s.cy <= m_workH) fit.push_back(s);
            if (fit.empty()) return false;
            const int n = static_cast<int>(fit.size());
            int at = dir > 0 ? -1 : n; // a size that is not in the list goes to the first or the last
            for (int i = 0; i < n; ++i) if (fit[i].cx == m_cfg.windowW && fit[i].cy == m_cfg.windowH) at = i;
            const SIZE s = fit[(at + dir + n) % n];
            m_cfg.windowW = s.cx;
            m_cfg.windowH = s.cy;
            break;
        }
        case 3: m_cfg.filter = static_cast<Filter>((static_cast<int>(m_cfg.filter) + dir + 3) % 3); break;
        default: m_cfg.blurSides = !m_cfg.blurSides; break;
    }
    return true;
}

bool Menu::activate() {
    if (m_tab == Controls) {
        if (m_row == kActionCount) { m_cfg.controls = default_controls(); return true; }
        m_captureCol = m_col;
        return false;
    }
    if (m_tab == Saves && m_row > 0) {
        if (std::exchange(m_sure, m_row) == m_row) m_chosen = m_row - 1;
        return false;
    }
    const bool reset = is_reset(m_row);
    const Config fresh;
    if (m_tab == Color && reset) {
        m_cfg.light = fresh.light; m_cfg.contrast = fresh.contrast; m_cfg.saturation = fresh.saturation;
        m_cfg.gamma = fresh.gamma; m_cfg.warmth = fresh.warmth;
        return true;
    }
    if (m_tab == OldTv && reset) {
        if (m_cfg.crt == Crt::Off) for (const auto key : kTubeKeys) m_cfg.*key = fresh.*key;
        set_tube();
        return true;
    }
    float lo, hi;
    return !slider(m_row, lo, hi) && step(m_row, 1);
}

bool Menu::clear_slot() {
    if (m_tab != Controls || m_row >= kActionCount) return false;
    m_captureCol = -1;
    const auto before = m_cfg.controls;
    if (!mod_common::clear_action_slot(m_cfg.controls, m_row, m_col)) return false;
    if (!stranded()) return true;
    m_cfg.controls = before;
    m_needed = true;
    return false;
}

// OK and Cancel always keep a key: without them the player has no way back.
bool Menu::stranded() const {
    for (int a = 0; a < kActionCount; ++a) if ((kActions[a].origVk == VK_RETURN || kActions[a].origVk == VK_ESCAPE) && !m_cfg.controls.slots[a].keys[0] && !m_cfg.controls.slots[a].keys[1]) return true;
    return false;
}

// A key or button belongs to one action: the other one loses it, and the menu says so.
bool Menu::bind_key(uint16_t vk) {
    vk = mod_common::normalize_bind_vk(vk);
    const int slot = m_captureCol;
    const auto before = m_cfg.controls;
    m_captureCol = -1;
    if (!mod_common::set_action_key_slot(m_cfg.controls, m_row, slot, vk)) return false;
    for (int a = 0; a < kActionCount; ++a) {
        if (a == m_row) continue;
        for (uint16_t& k : m_cfg.controls.slots[a].keys) if (mod_common::normalize_bind_vk(k) == vk) { k = 0; m_takenFrom = a; }
    }
    if (!stranded()) return true;
    m_cfg.controls = before;
    m_takenFrom = -1;
    m_needed = true;
    return false;
}

bool Menu::on_pad_button(PadButton b) {
    if (!capturing_pad()) return false;
    const int slot = m_captureCol - 2;
    m_captureCol = -1;
    m_takenFrom = -1;
    mod_common::set_action_pad_slot(m_cfg.controls, m_row, slot, b);
    for (int a = 0; a < kActionCount; ++a) {
        if (a == m_row) continue;
        for (PadButton& p : m_cfg.controls.slots[a].pads) if (p == b) { p = PadButton::None; m_takenFrom = a; }
    }
    return true;
}

bool Menu::on_key(uint16_t vk, bool shift, bool repeated) {
    m_needed = false;
    if (repeated && (m_captureCol >= 0 || !((vk >= VK_LEFT && vk <= VK_DOWN) || vk == VK_PRIOR || vk == VK_NEXT))) return false; // a held Enter would load a save
    m_takenFrom = -1;
    if (m_captureCol >= 0) {
        const bool bindsEsc = capturing_key() && kActions[m_row].origVk == VK_ESCAPE;
        if (vk == VK_ESCAPE && !bindsEsc) { m_captureCol = -1; return false; }
        if (vk == VK_DELETE || vk == VK_BACK) return clear_slot();
        return capturing_key() && !mod_common::is_reserved_system_key(vk) && bind_key(vk);
    }
    switch (vk) {
        case VK_ESCAPE: return on_nav(PadNavEvent::Cancel);
        case VK_UP: return on_nav(PadNavEvent::Up);
        case VK_DOWN: return on_nav(PadNavEvent::Down);
        case VK_LEFT: return on_nav(PadNavEvent::Left);
        case VK_RIGHT: return on_nav(PadNavEvent::Right);
        case VK_RETURN: case VK_SPACE: return on_nav(PadNavEvent::Confirm);
        case VK_DELETE: case VK_BACK: return on_nav(PadNavEvent::Clear);
        case VK_PRIOR: return on_nav(PadNavEvent::PrevTab);
        case VK_NEXT: return on_nav(PadNavEvent::NextTab);
        case VK_TAB: return on_nav(shift ? PadNavEvent::PrevTab : PadNavEvent::NextTab);
        default: return false;
    }
}

bool Menu::on_nav(PadNavEvent ev) {
    m_takenFrom = -1;
    if (m_captureCol >= 0) {
        if (ev == PadNavEvent::Cancel) m_captureCol = -1;
        return false;
    }
    if (m_tab == History && (ev == PadNavEvent::Up || ev == PadNavEvent::Down)) return on_wheel(ev == PadNavEvent::Up ? -1 : 1);
    const int rows = row_count();
    switch (ev) {
        case PadNavEvent::Up: m_sure = -1; m_row = (m_row + rows - 1) % rows; return false;
        case PadNavEvent::Down: m_sure = -1; m_row = (m_row + 1) % rows; return false;
        case PadNavEvent::Left:
        case PadNavEvent::Right: {
            const int dir = ev == PadNavEvent::Right ? 1 : -1;
            if (m_tab != Controls) return step(m_row, dir);
            m_col = (m_col + dir + 4) % 4;
            return false;
        }
        case PadNavEvent::Confirm: return activate();
        case PadNavEvent::Clear: return clear_slot();
        case PadNavEvent::Cancel: toggle(); return false;
        case PadNavEvent::PrevTab:
        case PadNavEvent::NextTab:
            for (int t = m_tab;;) if (has(t = (t + (ev == PadNavEvent::NextTab ? 1 : TabCount - 1)) % TabCount)) return open_tab(t), false;
        default: return false;
    }
}

bool Menu::set_slider(int row, int x) {
    float lo = 0, hi = 1;
    float* v = slider(row, lo, hi);
    if (!v) return false;
    const RECT& t = m_rows[row].track;
    const float at = std::clamp(static_cast<float>(x - t.left) / (t.right - t.left), 0.0f, 1.0f);
    *v = lo + (hi - lo) * std::round(at * 100) / 100; // so that the middle, which changes nothing, can be hit
    return true;
}

bool Menu::on_mouse_move(int x, int y, bool leftDown) {
    if (m_captureCol >= 0) return false;
    x -= m_card.left;
    y -= m_card.top;
    for (int i = 0; i < row_count(); ++i) {
        const Row& r = m_rows[i];
        if (!inside(r.all, x, y)) continue;
        m_row = i;
        for (int c = 0; c < 4; ++c) if (inside(r.slots[c], x, y)) m_col = c;
        return leftDown && x >= r.track.left - 8 && x < r.track.right + 8 && set_slider(i, x);
    }
    return false;
}

bool Menu::on_mouse_button(uint16_t vk, int x, int y) {
    m_takenFrom = -1;
    x -= m_card.left;
    y -= m_card.top;
    if (m_captureCol >= 0) {
        const bool onSlot = inside(m_rows[m_row].slots[m_captureCol], x, y);
        if (capturing_key() && (onSlot || vk > VK_RBUTTON)) return bind_key(vk);
        m_captureCol = -1;
        return false;
    }
    if (vk != VK_LBUTTON) return false;
    if (inside(m_close, x, y)) { toggle(); return false; }
    for (int t = 0; t < TabCount; ++t) {
        if (!inside(m_tabs[t], x, y)) continue;
        open_tab(t);
        return false;
    }
    for (int i = 0; i < row_count(); ++i) {
        const Row& r = m_rows[i];
        if (!inside(r.all, x, y)) continue;
        m_row = i;
        if (m_tab == Controls) {
            if (i == kActionCount) return activate();
            for (int c = 0; c < 4; ++c) if (inside(r.slots[c], x, y)) { m_col = c; return activate(); }
            return false;
        }
        if (inside(r.less, x, y)) return step(i, -1);
        if (inside(r.more, x, y)) return step(i, 1);
        float lo, hi;
        if (slider(i, lo, hi)) return x >= r.track.left - 8 && x < r.track.right + 8 && set_slider(i, x);
        return activate();
    }
    return false;
}

bool Menu::on_wheel(int dir) {
    if (m_tab == History) m_row = std::max(0, m_row + dir); // render() finds the other end
    return false;
}

HCURSOR Menu::pointer() {
    const ThemePicture& p = m_look.pointer;
    const float zoom = m_scale * 720 / std::max(1, m_look.lines);
    if (!p) return LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(IDC_ARROW));
    if (zoom == m_pointerZoom && m_pointer) return m_pointer;
    const int w = std::lround(p.w * zoom), h = std::lround(p.h * zoom);
    BITMAPINFO bi{};
    bi.bmiHeader = {sizeof(BITMAPINFOHEADER), w, -h, 1, 32, BI_RGB, 0, 0, 0, 0, 0};
    void* bits = nullptr;
    const HBITMAP color = CreateDIBSection(nullptr, &bi, DIB_RGB_COLORS, &bits, nullptr, 0), mask = CreateBitmap(w, h, 1, 1, nullptr);
    if (color && mask) {
        std::vector<uint8_t> opaque(static_cast<size_t>(w) * h);
        auto* points = static_cast<uint32_t*>(bits);
        std::fill_n(points, opaque.size(), 0);
        draw_frame(points, opaque.data(), w, h, {p, 0, 0, 0, 0}, {0, 0, w, h}, zoom);
        for (size_t i = 0; i < opaque.size(); ++i) points[i] |= static_cast<uint32_t>(opaque[i]) << 24;
        ICONINFO info{FALSE, 0, 0, mask, color};
        if (const auto made = reinterpret_cast<HCURSOR>(CreateIconIndirect(&info))) {
            if (m_pointer) DestroyCursor(m_pointer);
            m_pointer = made;
            m_pointerZoom = zoom;
        }
    }
    if (color) DeleteObject(color);
    if (mask) DeleteObject(mask);
    return m_pointer ? m_pointer : LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(IDC_ARROW));
}

const std::vector<uint32_t>& Menu::render_note(const std::wstring& s, SIZE& size) {
    const auto px = [&](float v) { return std::max(1, static_cast<int>(std::lround(v * m_scale))); };
    const HDC dc = CreateCompatibleDC(nullptr);
    const HFONT font = CreateFontW(-std::max(px(17 * m_look.letter), 11), 0, 0, 0, m_look.weight, 0, 0, 0, DEFAULT_CHARSET, OUT_TT_PRECIS, CLIP_DEFAULT_PRECIS, ANTIALIASED_QUALITY, DEFAULT_PITCH | FF_SWISS, m_look.font);
    const HGDIOBJ oldFont = SelectObject(dc, font);
    GetTextExtentPoint32W(dc, s.c_str(), static_cast<int>(s.size()), &size);
    size.cx += px(36);
    size.cy += px(16);
    BITMAPINFO bi{};
    bi.bmiHeader = {sizeof(BITMAPINFOHEADER), size.cx, -size.cy, 1, 32, BI_RGB, 0, 0, 0, 0, 0};
    void* bits = nullptr;
    m_pixels.clear();
    if (const HBITMAP bmp = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0)) {
        const HGDIOBJ oldBmp = SelectObject(dc, bmp);
        RECT all{0, 0, size.cx, size.cy};
        SetDCBrushColor(dc, m_look.back);
        FillRect(dc, &all, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
        SetDCBrushColor(dc, m_look.lineChosen);
        FrameRect(dc, &all, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, m_look.text);
        DrawTextW(dc, s.c_str(), -1, &all, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
        GdiFlush();
        const auto* points = static_cast<const uint32_t*>(bits);
        m_pixels.assign(points, points + size.cx * size.cy);
        for (uint32_t& p : m_pixels) p |= 0xFF000000u;
        SelectObject(dc, oldBmp);
        DeleteObject(bmp);
    }
    SelectObject(dc, oldFont);
    DeleteObject(font);
    DeleteDC(dc);
    return m_pixels;
}

const std::vector<uint32_t>& Menu::render() {
    const int w = m_card.right - m_card.left, h = m_card.bottom - m_card.top;
    const auto px = [&](float v) { return std::max(1, static_cast<int>(std::lround(v * m_scale))); };

    BITMAPINFO bi{};
    bi.bmiHeader = {sizeof(BITMAPINFOHEADER), w, -h, 1, 32, BI_RGB, 0, 0, 0, 0, 0};
    void* bits = nullptr;
    const HDC dc = CreateCompatibleDC(nullptr);
    const HBITMAP bmp = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!dc || !bmp) { m_pixels.clear(); DeleteDC(dc); return m_pixels; }
    const HGDIOBJ oldBmp = SelectObject(dc, bmp), oldFont = GetCurrentObject(dc, OBJ_FONT);
    const MenuTheme& look = m_look;
    const auto font = [&](float size, int weight) {
        return CreateFontW(-std::max(px(size * look.letter), 11), 0, 0, 0, weight, 0, 0, 0, DEFAULT_CHARSET, OUT_TT_PRECIS, CLIP_DEFAULT_PRECIS, ANTIALIASED_QUALITY, DEFAULT_PITCH | FF_SWISS, look.font);
    };
    const HFONT big = font(20, look.titleWeight), normal = font(17, look.weight), small_ = font(14, look.smallWeight);
    const auto fill = [&](const RECT& r, COLORREF c) { if (c == CLR_INVALID) return; SetDCBrushColor(dc, c); FillRect(dc, &r, static_cast<HBRUSH>(GetStockObject(DC_BRUSH))); };
    const auto frame = [&](const RECT& r, COLORREF c) { if (c == CLR_INVALID) return; SetDCBrushColor(dc, c); FrameRect(dc, &r, static_cast<HBRUSH>(GetStockObject(DC_BRUSH))); };
    const auto text = [&](RECT r, const std::wstring& s, HFONT f, COLORREF c, UINT align) {
        SelectObject(dc, f);
        const UINT how = align | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX | DT_END_ELLIPSIS;
        if (look.shadow != CLR_INVALID) {
            RECT under = r;
            OffsetRect(&under, px(1), px(1));
            SetTextColor(dc, look.shadow);
            DrawTextW(dc, s.c_str(), -1, &under, how);
        }
        SetTextColor(dc, c);
        DrawTextW(dc, s.c_str(), -1, &r, how);
    };
    const auto pad = [&](RECT r, float x) { r.left += px(x); r.right -= px(x); return r; };
    SetBkMode(dc, TRANSPARENT);

    // Pictures of the theme go straight into the points; what GDI draws later is told apart by comparing with `under`.
    auto* points = static_cast<uint32_t*>(bits);
    std::vector<uint32_t> under;
    std::vector<uint8_t> opaque;
    const float zoom = m_scale * 720 / std::max(1, look.lines);
    const auto paste = [&](const ThemeFrame& f, const RECT& r) {
        if (!f || !look.card) return false;
        GdiFlush();
        draw_frame(points, opaque.data(), w, h, f, r, zoom);
        for (int y = std::max(0L, r.top); y < std::min<int>(h, r.bottom); ++y) std::copy(points + y * w + std::max(0L, r.left), points + y * w + std::min<int>(w, r.right), under.begin() + y * w + std::max(0L, r.left));
        return true;
    };
    const RECT card{0, 0, w, h};
    if (look.card) {
        under.assign(static_cast<size_t>(w) * h, 0);
        opaque.assign(static_cast<size_t>(w) * h, 0);
        paste(look.card, card);
    } else {
        fill(card, look.back);
        frame(card, look.lineChosen);
    }
    const auto button = [&](const RECT& r, bool chosen, COLORREF plain) {
        if (paste(chosen ? look.buttonChosen : look.button, r)) return;
        fill(r, chosen ? look.buttonChosenBack : look.buttonBack != CLR_INVALID ? look.buttonBack : plain);
        frame(r, chosen ? look.lineChosen : look.line);
    };
    const auto row_box = [&](float x, float y, float bw, float bh) { const RECT& in = look.inset; return RECT{px(x + in.left), px(y + in.top), px(x + in.left + bw), px(y + in.top + bh)}; };
    text(row_box(look.titleCentered ? 70.0f : 24.0f, 12, 780, 36), utf8_to_wstring(kGameTitle), big, look.title, look.titleCentered ? DT_CENTER : DT_LEFT);
    if (!paste({look.close, 0, 0, 0, 0}, {m_close.right - (m_close.bottom - m_close.top), m_close.top, m_close.right, m_close.bottom})) {
        button(m_close, false, CLR_INVALID);
        text(m_close, L"X", normal, look.text, DT_CENTER);
    }
    for (int t = 0; t < TabCount; ++t) {
        if (!has(t)) continue;
        button(m_tabs[t], t == m_tab, look.rowBack);
        text(m_tabs[t], kTabNames[t], normal, t == m_tab ? look.tabChosen : look.tab, DT_CENTER);
    }
    text(row_box(560, 12, 288, 36), m_gamepad ? L"Gamepad connected" : L"No gamepad found", small_, m_gamepad ? look.good : look.dim, DT_RIGHT);

    if (m_tab == Controls) {
        for (int c = 0; c < 4; ++c) {
            RECT r = m_rows[0].slots[c];
            r.top = px(108.0f + look.inset.top);
            r.bottom = px(132.0f + look.inset.top);
            text(r, kColumns[c], small_, look.title, DT_CENTER);
        }
    }
    if (m_tab == History) {
        const RECT page = row_box(24, 112, kCardW - 48, 480);
        fill(page, look.rowBack);
        const RECT inner{page.left + px(16), page.top + px(10), page.right - px(24), page.bottom - px(10)};
        const auto paragraph = [&](const std::wstring& s, int top, UINT how) {
            RECT r{inner.left, top, inner.right, inner.bottom};
            return DrawTextW(dc, s.c_str(), -1, &r, DT_WORDBREAK | DT_NOPREFIX | how); // its height
        };
        SelectObject(dc, normal);
        std::vector<int> heights;
        for (const Speech& s : m_speeches) heights.push_back((s.who.empty() ? 0 : paragraph(s.who, 0, DT_CALCRECT)) + (s.text.empty() ? 0 : paragraph(s.text, 0, DT_CALCRECT)) + px(12));
        int last = static_cast<int>(heights.size()), room = inner.bottom - inner.top + px(12); // the last one that can be the first of the page
        while (last > 0 && heights[last - 1] <= room) room -= heights[--last];
        m_row = std::min(m_row, last);
        int y = inner.top;
        for (size_t i = m_row; i < heights.size() && y + heights[i] - px(12) <= inner.bottom; ++i) {
            const Speech& s = m_speeches[i];
            int at = y;
            SetTextColor(dc, look.title);
            if (!s.who.empty()) at += paragraph(s.who, at, 0);
            SetTextColor(dc, look.text);
            paragraph(s.text, at, 0);
            y += heights[i];
        }
        if (heights.empty()) text(page, L"Nothing has been said yet", normal, look.dim, DT_CENTER);
        if (last > 0) {
            const RECT track{page.right - px(12), inner.top, page.right - px(6), inner.bottom};
            const int all = track.bottom - track.top, bar = std::max(px(24), all / (last + 1));
            fill(track, look.field);
            fill({track.left, track.top + (all - bar) * m_row / last, track.right, track.top + (all - bar) * m_row / last + bar}, look.bar);
        }
    }
    for (int i = 0; i < row_count() && m_tab != History; ++i) {
        const Row& r = m_rows[i];
        const bool focus = i == m_row;
        const bool pictured = paste(focus ? look.rowChosen : i == row_count() - 1 && r.less.right == 0 && m_tab != Saves && look.button ? look.button : look.row, r.all); // the last one: back to the default
        if (!pictured) fill(r.all, focus ? look.rowChosenBack : look.rowBack);
        if (focus && look.cursor && look.card) {
            const ThemePicture& c = look.cursor;
            const int cw = std::lround(c.w * zoom), ch = std::lround(c.h * zoom), left = r.all.left - cw + static_cast<int>(std::lround(look.cursorX * zoom)), top = (r.all.top + r.all.bottom - ch) / 2;
            paste({c, 0, 0, 0, 0}, {left, top, left + cw, top + ch});
        }
        if (m_tab == Controls && i < kActionCount) {
            text(pad(r.all, 10), label(i), small_, focus ? look.textChosen : look.text, DT_LEFT);
            for (int c = 0; c < 4; ++c) {
                const auto& b = m_cfg.controls.slots[i];
                std::wstring s = L"\u2014";
                if (focus && m_captureCol == c) s = L"Press...";
                else if (c < 2 && b.keys[c]) {
                    s = utf8_to_wstring(mod_common::format_key_name(b.keys[c]));
                    for (const KeyText& k : kKeyNames) if (k.vk == b.keys[c]) s = k.text;
                } else if (c >= 2 && b.pads[c - 2] != PadButton::None) {
                    s = utf8_to_wstring(mod_common::pad_button_name(b.pads[c - 2]));
                    for (const PadText& k : kPadNames) if (k.button == b.pads[c - 2]) s = k.text;
                    if (m_sony) for (const PadText& k : kSonyNames) if (k.button == b.pads[c - 2]) s = k.text;
                }
                const bool here = focus && m_col == c;
                fill(r.slots[c], here && m_captureCol == c ? look.waiting : look.field);
                frame(r.slots[c], here ? look.lineChosen : look.fieldLine);
                text(pad(r.slots[c], 4), s, small_, look.value, DT_CENTER);
            }
            continue;
        }
        if (!pictured) frame(r.all, focus ? look.lineChosen : look.rowBack);
        if (m_tab == Saves && i > 0) {
            const Autosave& s = m_saves[i - 1];
            const RECT picture{r.all.left + px(6), r.all.top + px(5), r.all.left + px(6) + px(96), r.all.top + px(5) + px(72)};
            BITMAPINFO from{};
            from.bmiHeader = {sizeof(BITMAPINFOHEADER), Autosave::kPictureW, -Autosave::kPictureH, 1, 32, BI_RGB, 0, 0, 0, 0, 0};
            SetStretchBltMode(dc, HALFTONE);
            StretchDIBits(dc, picture.left, picture.top, picture.right - picture.left, picture.bottom - picture.top, 0, 0, Autosave::kPictureW, Autosave::kPictureH, s.picture.data(), &from, DIB_RGB_COLORS, SRCCOPY);
            const int middle = (r.all.top + r.all.bottom) / 2, left = picture.right + px(16), right = r.all.right - px(200);
            text({left, middle - px(28), right, middle}, label(i), normal, focus ? look.textChosen : look.text, DT_LEFT);
            text({left, middle, right, middle + px(26)}, date(s.when), small_, look.dim, DT_LEFT);
            text({right, r.all.top, r.all.right - px(16), r.all.bottom}, value(i), normal, m_sure == i ? look.notice : look.value, DT_RIGHT);
            continue;
        }
        if (r.less.right == 0 || is_reset(i)) { // a button
            if (!focus && !pictured) frame(r.all, look.line);
            text(r.all, label(i), normal, focus ? look.textChosen : look.text, DT_CENTER);
            continue;
        }
        text(pad(r.all, 14), label(i), normal, focus ? look.textChosen : look.text, DT_LEFT);
        for (const auto& [b, s] : {std::pair{&r.less, L"\u2039"}, std::pair{&r.more, L"\u203A"}}) {
            button(*b, false, look.field);
            text(*b, s, big, look.title, DT_CENTER);
        }
        float lo = 0, hi = 1;
        RECT v{r.less.right, r.all.top, r.more.left, r.all.bottom};
        if (const float* s = slider(i, lo, hi)) {
            RECT done = r.track;
            fill(r.track, look.field);
            frame(r.track, look.line);
            done.right = done.left + std::lround((done.right - done.left) * (*s - lo) / (hi - lo));
            fill(done, look.bar);
            v.left = r.track.right;
        }
        text(v, value(i), normal, look.value, DT_CENTER);
    }

    if (m_tab == Saves && m_saves.empty()) text(row_box(24, 164, kCardW - 48, 120), L"No automatic save yet", normal, look.dim, DT_CENTER);

    std::wstring help;
    if (capturing_key()) help = L"Press the new key   \u2022   Delete: leave empty   \u2022   Esc: give up";
    else if (capturing_pad()) help = L"Press the new gamepad button   \u2022   Delete: leave empty   \u2022   Esc: give up";
    else if (m_sure > 0) help = L"What was not saved will be lost. Once more to load it";
    else if (m_needed) help = L"OK and Cancel need at least one key: give them another one first";
    else if (m_takenFrom >= 0) help = L"It was also used by \u201C" + label(m_takenFrom) + L"\u201D, which lost it";
    else if (!m_saved) help = L"The choices work now, but could not be saved: the folder of the game does not allow it";
    else {
        const std::wstring ok = m_sony ? L"Cross" : L"A", back = m_sony ? L"Circle" : L"B", clear = m_sony ? L"Square" : L"X";
        const std::wstring menu = m_can.start ? (m_sony ? L"Options" : L"Start") : m_sony ? L"Share + Options" : L"Back + Start", page = m_sony ? L"L1, R1" : L"LB, RB";
        if (m_tab == Controls) help = L"Enter / " + ok + L": change   \u2022   Delete / " + clear + L": leave empty   \u2022   " + (kLeftStickPoints ? L"Left" : L"Right") + L" stick: pointer   \u2022   " + menu + L": this menu";
        else if (m_tab == History) help = L"Up, Down / wheel: earlier and later   \u2022   Tab / " + page + L": page   \u2022   Esc / " + back + L": close";
        else if (m_tab == Saves) help = L"Enter / " + ok + L": load, twice   \u2022   Tab / " + page + L": page   \u2022   Esc / " + back + L": close   \u2022   The saves of the game stay as they are";
        else help = L"Arrows: choose and change   \u2022   Tab / " + page + L": page   \u2022   Esc / " + back + L": close   \u2022   Saved automatically";
    }
    text(row_box(24, 602, kCardW - 48, 28), help, small_, m_captureCol >= 0 || m_needed || m_takenFrom >= 0 || m_sure > 0 || !m_saved ? look.notice : look.dim, DT_CENTER);

    GdiFlush();
    m_pixels.assign(points, points + static_cast<size_t>(w) * h);
    if (look.card) for (size_t i = 0; i < m_pixels.size(); ++i) m_pixels[i] = (m_pixels[i] & 0xFFFFFF) | (((m_pixels[i] ^ under[i]) & 0xFFFFFF) ? 0xFFu : opaque[i]) << 24;
    else for (uint32_t& p : m_pixels) p = (p & 0xFFFFFF) | ((p & 0xFFFFFF) == ((look.back & 0xFF) << 16 | (look.back & 0xFF00) | (look.back >> 16)) ? 0xEC000000u : 0xFF000000u);
    SelectObject(dc, oldFont);
    SelectObject(dc, oldBmp);
    for (const HGDIOBJ o : {HGDIOBJ(big), HGDIOBJ(normal), HGDIOBJ(small_), HGDIOBJ(bmp)}) DeleteObject(o);
    DeleteDC(dc);
    return m_pixels;
}

} // namespace mod
