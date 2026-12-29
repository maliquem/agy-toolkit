#include "input_mapper.h"

#include "common_str.h"
#include "sony_pad.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace mod_common {
namespace {

constexpr uint16_t kXBtnDPadUp = 0x0001u;
constexpr uint16_t kXBtnDPadDown = 0x0002u;
constexpr uint16_t kXBtnDPadLeft = 0x0004u;
constexpr uint16_t kXBtnDPadRight = 0x0008u;
constexpr uint16_t kXBtnStart = 0x0010u;
constexpr uint16_t kXBtnBack = 0x0020u;
constexpr uint16_t kXBtnLThumb = 0x0040u;
constexpr uint16_t kXBtnRThumb = 0x0080u;
constexpr uint16_t kXBtnLB = 0x0100u;
constexpr uint16_t kXBtnRB = 0x0200u;
constexpr uint16_t kXBtnA = 0x1000u;
constexpr uint16_t kXBtnB = 0x2000u;
constexpr uint16_t kXBtnX = 0x4000u;
constexpr uint16_t kXBtnY = 0x8000u;

constexpr DWORD kErrSuccess = 0u;

struct KeyTokenEntry {
    uint16_t vk;
    const char* token;
    bool canonical;
};

// Single source of truth for VK serialization and case-insensitive token/alias parsing.
// VK_OEM_COMMA serializes as "Comma" so comma-delimited INI pairs never split inside a token.
constexpr KeyTokenEntry kKeyTokenTable[] = {
    {0, "None", true},
    {0, "---", false},
    {0, "unbound", false},
    {VK_LBUTTON, "LClick", true},
    {VK_LBUTTON, "lbutton", false},
    {VK_LBUTTON, "mouse1", false},
    {VK_RBUTTON, "RClick", true},
    {VK_RBUTTON, "rbutton", false},
    {VK_RBUTTON, "mouse2", false},
    {VK_MBUTTON, "MClick", true},
    {VK_MBUTTON, "mbutton", false},
    {VK_MBUTTON, "mouse3", false},
    {VK_XBUTTON1, "Mouse4", true},
    {VK_XBUTTON1, "xbutton1", false},
    {VK_XBUTTON2, "Mouse5", true},
    {VK_XBUTTON2, "xbutton2", false},
    {VK_BACK, "Backspace", true},
    {VK_BACK, "back", false},
    {VK_TAB, "Tab", true},
    {VK_RETURN, "Enter", true},
    {VK_RETURN, "return", false},
    {VK_SHIFT, "Shift", true},
    {VK_SHIFT, "lshift", false},
    {VK_SHIFT, "rshift", false},
    {VK_CONTROL, "Ctrl", true},
    {VK_CONTROL, "control", false},
    {VK_CONTROL, "lctrl", false},
    {VK_CONTROL, "rctrl", false},
    {VK_MENU, "Alt", true},
    {VK_MENU, "menu", false},
    {VK_MENU, "lalt", false},
    {VK_MENU, "ralt", false},
    {VK_PAUSE, "Pause", true},
    {VK_CAPITAL, "CapsLock", true},
    {VK_CAPITAL, "caps", false},
    {VK_ESCAPE, "Esc", true},
    {VK_ESCAPE, "escape", false},
    {VK_SPACE, "Space", true},
    {VK_SPACE, "spacebar", false},
    {VK_PRIOR, "PageUp", true},
    {VK_PRIOR, "pgup", false},
    {VK_PRIOR, "prior", false},
    {VK_NEXT, "PageDown", true},
    {VK_NEXT, "pgdn", false},
    {VK_NEXT, "next", false},
    {VK_END, "End", true},
    {VK_HOME, "Home", true},
    {VK_LEFT, "Left", true},
    {VK_UP, "Up", true},
    {VK_RIGHT, "Right", true},
    {VK_DOWN, "Down", true},
    {VK_INSERT, "Insert", true},
    {VK_INSERT, "ins", false},
    {VK_DELETE, "Delete", true},
    {VK_DELETE, "del", false},
    {VK_ADD, "Num+", true},
    {VK_ADD, "add", false},
    {VK_ADD, "numadd", false},
    {VK_SUBTRACT, "Num-", true},
    {VK_SUBTRACT, "sub", false},
    {VK_SUBTRACT, "subtract", false},
    {VK_SUBTRACT, "numsub", false},
    {VK_MULTIPLY, "Num*", true},
    {VK_MULTIPLY, "multiply", false},
    {VK_DIVIDE, "Num/", true},
    {VK_DIVIDE, "divide", false},
    {VK_DECIMAL, "Num.", true},
    {VK_DECIMAL, "decimal", false},
    {VK_OEM_PLUS, "=", true},
    {VK_OEM_MINUS, "-", true},
    {VK_OEM_COMMA, "Comma", true},
    {VK_OEM_PERIOD, ".", true},
    {VK_OEM_1, "Semicolon", true},
    {VK_OEM_1, ";", false},
    {VK_OEM_2, "/", true},
    {VK_OEM_3, "`", true},
    {VK_OEM_4, "[", true},
    {VK_OEM_5, "\\", true},
    {VK_OEM_6, "]", true},
    {VK_OEM_7, "'", true},
};

struct PadTokenEntry {
    PadButton btn;
    const char* token;
    bool canonical;
};

constexpr PadTokenEntry kPadTokenTable[] = {
    {PadButton::DPadUp, "DPadUp", true},
    {PadButton::DPadDown, "DPadDown", true},
    {PadButton::DPadLeft, "DPadLeft", true},
    {PadButton::DPadRight, "DPadRight", true},
    {PadButton::LStickUp, "LStickUp", true},
    {PadButton::LStickDown, "LStickDown", true},
    {PadButton::LStickLeft, "LStickLeft", true},
    {PadButton::LStickRight, "LStickRight", true},
    {PadButton::RStickUp, "RStickUp", true},
    {PadButton::RStickDown, "RStickDown", true},
    {PadButton::RStickLeft, "RStickLeft", true},
    {PadButton::RStickRight, "RStickRight", true},
    {PadButton::A, "A", true},
    {PadButton::B, "B", true},
    {PadButton::X, "X", true},
    {PadButton::Y, "Y", true},
    {PadButton::LB, "LB", true},
    {PadButton::LB, "l1", false},
    {PadButton::RB, "RB", true},
    {PadButton::RB, "r1", false},
    {PadButton::LT, "LT", true},
    {PadButton::LT, "l2", false},
    {PadButton::RT, "RT", true},
    {PadButton::RT, "r2", false},
    {PadButton::Back, "Back", true},
    {PadButton::Back, "select", false},
    {PadButton::Back, "view", false},
    {PadButton::Start, "Start", true},
    {PadButton::Start, "menu", false},
    {PadButton::LThumb, "LThumb", true},
    {PadButton::LThumb, "l3", false},
    {PadButton::LThumb, "ls", false},
    {PadButton::RThumb, "RThumb", true},
    {PadButton::RThumb, "r3", false},
    {PadButton::RThumb, "rs", false},
};

bool eq_lower_ascii(const std::string& lowerStr, const char* literal) {
    size_t i = 0;
    for (; literal[i] != '\0'; ++i) {
        if (i >= lowerStr.size()) return false;
        const unsigned char litCh = static_cast<unsigned char>(literal[i]);
        if (lowerStr[i] != static_cast<char>(std::tolower(litCh))) return false;
    }
    return i == lowerStr.size();
}

void push_nav(XInputPollOutput& out, PadNavEvent ev) {
    if (ev != PadNavEvent::None && out.navCount < out.navEvents.size()) {
        out.navEvents[out.navCount++] = ev;
    }
}

void split_pair(const std::string& val, std::string& a, std::string& b) {
    const size_t comma = val.find(',');
    if (comma == std::string::npos) {
        a = trim_ascii(val);
        b.clear();
    } else {
        a = trim_ascii(val.substr(0, comma));
        b = trim_ascii(val.substr(comma + 1));
    }
}

} // namespace

InputBindings make_default_input_bindings(const ActionDef* defs, size_t defCount) {
    InputBindings b{};
    if (!defs) return b;
    b.count = std::min(defCount, kMaxControlActions);
    for (size_t i = 0; i < b.count; ++i) {
        b.slots[i] = defs[i].defaults;
    }
    return b;
}

uint16_t normalize_bind_vk(uint16_t vk) {
    switch (vk) {
        case VK_LCONTROL:
        case VK_RCONTROL:
            return VK_CONTROL;
        case VK_LSHIFT:
        case VK_RSHIFT:
            return VK_SHIFT;
        case VK_LMENU:
        case VK_RMENU:
            return VK_MENU;
        default:
            return vk;
    }
}

bool is_reserved_system_key(uint16_t vk) {
    return vk == VK_HOME || vk == VK_F11 || (vk && vk == g_secondMenuKey);
}

const char* key_token_name(uint16_t vk, char* scratchBuf, size_t scratchLen) {
    const uint16_t n = normalize_bind_vk(vk);
    for (const auto& entry : kKeyTokenTable) {
        if (entry.canonical && entry.vk == n) {
            return entry.token;
        }
    }
    if (!scratchBuf || scratchLen < 8) return "Key";
    if (n >= 'A' && n <= 'Z') {
        std::snprintf(scratchBuf, scratchLen, "%c", static_cast<char>(n));
    } else if (n >= '0' && n <= '9') {
        std::snprintf(scratchBuf, scratchLen, "%c", static_cast<char>(n));
    } else if (n >= VK_F1 && n <= VK_F12) {
        std::snprintf(scratchBuf, scratchLen, "F%u", static_cast<unsigned>(n - VK_F1 + 1u));
    } else if (n >= VK_NUMPAD0 && n <= VK_NUMPAD9) {
        std::snprintf(scratchBuf, scratchLen, "Num%u", static_cast<unsigned>(n - VK_NUMPAD0));
    } else {
        std::snprintf(scratchBuf, scratchLen, "0x%02X", static_cast<unsigned>(n));
    }
    return scratchBuf;
}

std::string format_key_name(uint16_t vk) {
    char buf[16] = {};
    return key_token_name(vk, buf, sizeof(buf));
}

uint16_t parse_key_token(const std::string& token) {
    const std::string s = lower_ascii(trim_ascii(token));
    if (s.empty()) return 0;
    for (const auto& entry : kKeyTokenTable) {
        if (eq_lower_ascii(s, entry.token)) {
            return entry.vk;
        }
    }
    if (s.size() == 1) {
        const unsigned char ch = static_cast<unsigned char>(s[0]);
        if (ch >= 'a' && ch <= 'z') return static_cast<uint16_t>(std::toupper(ch));
        if (ch >= '0' && ch <= '9') return static_cast<uint16_t>(ch);
    }
    if (s.size() >= 2 && s[0] == 'f') {
        char* end = nullptr;
        const long fnum = std::strtol(s.c_str() + 1, &end, 10);
        if (end && *end == '\0' && fnum >= 1 && fnum <= 12) {
            return static_cast<uint16_t>(VK_F1 + (fnum - 1));
        }
    }
    if (s.size() == 4 && s.rfind("num", 0) == 0 && s[3] >= '0' && s[3] <= '9') {
        return static_cast<uint16_t>(VK_NUMPAD0 + (s[3] - '0'));
    }
    if (s.size() >= 3 && s.rfind("0x", 0) == 0) {
        char* end = nullptr;
        const unsigned long hex = std::strtoul(s.c_str() + 2, &end, 16);
        if (end && *end == '\0' && hex > 0 && hex < 256) {
            return normalize_bind_vk(static_cast<uint16_t>(hex));
        }
    }
    return 0;
}

const char* pad_button_name(PadButton btn) {
    for (const auto& entry : kPadTokenTable) {
        if (entry.canonical && entry.btn == btn) {
            return entry.token;
        }
    }
    return "None";
}

PadButton parse_pad_button_token(const std::string& token) {
    const std::string s = lower_ascii(trim_ascii(token));
    if (s.empty() || s == "none" || s == "---" || s == "unbound") return PadButton::None;
    for (const auto& entry : kPadTokenTable) {
        if (eq_lower_ascii(s, entry.token)) {
            return entry.btn;
        }
    }
    return PadButton::None;
}

bool set_action_key_slot(InputBindings& bindings, size_t actionIdx, int slot, uint16_t vk) {
    if (actionIdx >= bindings.count || slot < 0 || slot > 1) return false;
    const uint16_t n = normalize_bind_vk(vk);
    if (n != 0 && is_reserved_system_key(n)) return false;
    ActionBinding& ab = bindings.slots[actionIdx];
    const int other = 1 - slot;
    if (n != 0 && ab.keys[other] == n) {
        ab.keys[other] = 0;
    }
    ab.keys[slot] = n;
    return true;
}

bool set_action_pad_slot(InputBindings& bindings, size_t actionIdx, int slot, PadButton btn) {
    if (actionIdx >= bindings.count || slot < 0 || slot > 1) return false;
    ActionBinding& ab = bindings.slots[actionIdx];
    const int other = 1 - slot;
    if (btn != PadButton::None && ab.pads[other] == btn) {
        ab.pads[other] = PadButton::None;
    }
    ab.pads[slot] = btn;
    return true;
}

bool clear_action_slot(InputBindings& bindings, size_t actionIdx, int col) {
    if (actionIdx >= bindings.count || col < 0 || col > 3) return false;
    if (col < 2) {
        bindings.slots[actionIdx].keys[col] = 0;
    } else {
        bindings.slots[actionIdx].pads[col - 2] = PadButton::None;
    }
    return true;
}

bool parse_controls_ini_kv(
    InputBindings& bindings,
    const ActionDef* defs,
    size_t defCount,
    const std::string& keyLower,
    const std::string& value) {
    if (!defs || keyLower.rfind("act_", 0) != 0) return false;
    const size_t limit = std::min(defCount, bindings.count);
    for (size_t i = 0; i < limit; ++i) {
        const std::string base = std::string("act_") + defs[i].id;
        if (keyLower == base + "_keys") {
            std::string t0, t1;
            split_pair(value, t0, t1);
            const uint16_t k0 = parse_key_token(t0);
            const uint16_t k1 = parse_key_token(t1);
            bindings.slots[i].keys[0] = (k0 != 0 && !is_reserved_system_key(k0)) ? k0 : 0;
            bindings.slots[i].keys[1] = (k1 != 0 && !is_reserved_system_key(k1) && k1 != bindings.slots[i].keys[0]) ? k1 : 0;
            return true;
        }
        if (keyLower == base + "_pads") {
            std::string t0, t1;
            split_pair(value, t0, t1);
            const PadButton p0 = parse_pad_button_token(t0);
            const PadButton p1 = parse_pad_button_token(t1);
            bindings.slots[i].pads[0] = p0;
            bindings.slots[i].pads[1] = (p1 != p0) ? p1 : PadButton::None;
            return true;
        }
    }
    return false;
}

void write_controls_ini_section(
    std::ostream& os,
    const InputBindings& bindings,
    const ActionDef* defs,
    size_t defCount) {
    if (!defs) return;
    const size_t limit = std::min(defCount, bindings.count);
    os << "\n[controls]\n"
       << "; Two keys and two gamepad buttons for each action. Home" << (g_secondMenuKey ? " and F1" : "") << " (menu) and F11 (full screen) are taken.\n";
    char b0[16] = {};
    char b1[16] = {};
    for (size_t i = 0; i < limit; ++i) {
        const auto& s = bindings.slots[i];
        os << "act_" << defs[i].id << "_keys="
           << key_token_name(s.keys[0], b0, sizeof(b0)) << ","
           << key_token_name(s.keys[1], b1, sizeof(b1)) << "\n";
        os << "act_" << defs[i].id << "_pads="
           << pad_button_name(s.pads[0]) << ","
           << pad_button_name(s.pads[1]) << "\n";
    }
}

void apply_radial_deadzone(int16_t rawX, int16_t rawY, int16_t deadzone, float& outX, float& outY) {
    const float fx = static_cast<float>(rawX);
    const float fy = static_cast<float>(rawY);
    const float mag = std::sqrt(fx * fx + fy * fy);
    const float dz = static_cast<float>(deadzone);
    if (mag <= dz || mag <= 0.0001f) {
        outX = 0.0f;
        outY = 0.0f;
        return;
    }
    const float norm = std::clamp((mag - dz) / (32767.0f - dz), 0.0f, 1.0f);
    outX = (fx / mag) * norm;
    outY = (fy / mag) * norm;
}

XInputGamepad::~XInputGamepad() {
    // Intentionally omit FreeLibrary(m_xinputDll) here: this object can live inside ddraw.dll and
    // unloading xinput*.dll during DLL teardown risks Win32 Loader Lock / destructor-order crashes.
    (void)m_xinputDll;
    m_getState = nullptr;
}

void XInputGamepad::set_get_state_fn_for_tests(FnXInputGetState fn) {
    m_testGetState = fn;
    reset_state();
}

void XInputGamepad::reset_state() {
    m_connected = false;
    m_activeSlot = -1;
    m_nextProbeMs.fill(0u);
    m_prevDown.fill(false);
    m_withheld.fill(false);
    m_prevLt = false;
    m_prevRt = false;
    m_prevChord = false;
    m_chordSuppressActive = false;
    m_cursorAccumX = 0.0f;
    m_cursorAccumY = 0.0f;
    m_navRepeatMs = 0u;
    m_navRepeatDir = PadNavEvent::None;
}

bool XInputGamepad::ensure_loaded() {
    if (m_testGetState) return true;
    if (m_loadAttempted) return m_getState != nullptr;
    m_loadAttempted = true;
    static constexpr const wchar_t* kDlls[] = {
        L"xinput1_4.dll",
        L"xinput9_1_0.dll",
        L"xinput1_3.dll",
    };
    for (const wchar_t* dllName : kDlls) {
        HMODULE mod = LoadLibraryW(dllName);
        if (!mod) continue;
        auto fn = reinterpret_cast<FnXInputGetState>(GetProcAddress(mod, "XInputGetState"));
        if (fn) {
            m_xinputDll = mod;
            m_getState = fn;
            return true;
        }
        FreeLibrary(mod);
    }
    return false;
}

XInputPollOutput XInputGamepad::poll(uint64_t nowMs, float dtSec, bool menuOpen) {
    XInputPollOutput out{};
    ensure_loaded();
    const FnXInputGetState getState = m_testGetState ? m_testGetState : m_getState;
    const auto sony = sony_pads().states();

    // The gamepad in use stays, until a button of another one is pressed.
    XInputStateData st{};
    int foundSlot = -1;
    for (int n = -1; n < 8; ++n) {
        const int slot = n < 0 ? m_activeSlot : n;
        if (slot < 0 || (n >= 0 && n == m_activeSlot)) continue;
        XInputStateData probe{};
        if (slot >= 4) {
            if (static_cast<size_t>(slot - 4) >= sony.size()) continue;
            probe.gamepad = sony[slot - 4];
        } else {
            if (!getState || nowMs < m_nextProbeMs[slot]) continue; // asking for an absent one is slow
            if (getState(static_cast<DWORD>(slot), &probe) != kErrSuccess) {
                m_nextProbeMs[slot] = nowMs + kDisconnectBackoffMs;
                continue;
            }
        }
        const auto pressed = [](const XInputGamepadData& g) { return g.wButtons || std::max(g.bLeftTrigger, g.bRightTrigger) > kTriggerPressThreshold; };
        if (foundSlot >= 0 && (pressed(st.gamepad) || !pressed(probe.gamepad))) continue;
        foundSlot = slot;
        st = probe;
    }

    if (foundSlot < 0) {
        if (m_connected) {
            m_prevDown.fill(false);
            m_withheld.fill(false);
            m_prevLt = m_prevRt = m_prevChord = m_chordSuppressActive = false;
            m_navRepeatDir = PadNavEvent::None;
            m_connected = false;
        }
        m_activeSlot = -1;
        return out;
    }

    m_connected = true;
    m_activeSlot = foundSlot;
    out.connected = true;
    out.activeSlot = foundSlot;
    out.sony = foundSlot >= 4;

    const auto& g = st.gamepad;
    float lx = 0.0f, ly = 0.0f, rx = 0.0f, ry = 0.0f;
    apply_radial_deadzone(g.sThumbLX, g.sThumbLY, static_cast<int16_t>(m_deadzone * 32767), lx, ly);
    apply_radial_deadzone(g.sThumbRX, g.sThumbRY, static_cast<int16_t>(m_deadzone * 32767), rx, ry);

    const bool ltNow = m_prevLt ? (g.bLeftTrigger >= kTriggerReleaseThreshold) : (g.bLeftTrigger > kTriggerPressThreshold);
    const bool rtNow = m_prevRt ? (g.bRightTrigger >= kTriggerReleaseThreshold) : (g.bRightTrigger > kTriggerPressThreshold);
    m_prevLt = ltNow;
    m_prevRt = rtNow;

    auto set_btn = [&](PadButton b, bool down) {
        out.down[static_cast<size_t>(b)] = down;
    };
    set_btn(PadButton::DPadUp, (g.wButtons & kXBtnDPadUp) != 0);
    set_btn(PadButton::DPadDown, (g.wButtons & kXBtnDPadDown) != 0);
    set_btn(PadButton::DPadLeft, (g.wButtons & kXBtnDPadLeft) != 0);
    set_btn(PadButton::DPadRight, (g.wButtons & kXBtnDPadRight) != 0);
    set_btn(PadButton::LStickUp, ly > 0.45f);
    set_btn(PadButton::LStickDown, ly < -0.45f);
    set_btn(PadButton::LStickLeft, lx < -0.45f);
    set_btn(PadButton::LStickRight, lx > 0.45f);
    set_btn(PadButton::RStickUp, ry > 0.45f);
    set_btn(PadButton::RStickDown, ry < -0.45f);
    set_btn(PadButton::RStickLeft, rx < -0.45f);
    set_btn(PadButton::RStickRight, rx > 0.45f);
    set_btn(PadButton::A, (g.wButtons & kXBtnA) != 0);
    set_btn(PadButton::B, (g.wButtons & kXBtnB) != 0);
    set_btn(PadButton::X, (g.wButtons & kXBtnX) != 0);
    set_btn(PadButton::Y, (g.wButtons & kXBtnY) != 0);
    set_btn(PadButton::LB, (g.wButtons & kXBtnLB) != 0);
    set_btn(PadButton::RB, (g.wButtons & kXBtnRB) != 0);
    set_btn(PadButton::LT, ltNow);
    set_btn(PadButton::RT, rtNow);
    set_btn(PadButton::Back, (g.wButtons & kXBtnBack) != 0);
    set_btn(PadButton::Start, (g.wButtons & kXBtnStart) != 0);
    set_btn(PadButton::LThumb, (g.wButtons & kXBtnLThumb) != 0);
    set_btn(PadButton::RThumb, (g.wButtons & kXBtnRThumb) != 0);

    const bool startDown = out.down[static_cast<size_t>(PadButton::Start)];
    const bool backDown = out.down[static_cast<size_t>(PadButton::Back)];
    const bool chordNow = startDown && backDown;
    if (chordNow && !m_prevChord) {
        out.toggleMenuChord = true;
        m_chordSuppressActive = true;
    } else if (!startDown && !backDown) {
        m_chordSuppressActive = false;
    }
    m_prevChord = chordNow;

    for (size_t b = 1; b < static_cast<size_t>(PadButton::Count); ++b) {
        out.pressed[b] = out.down[b] && !m_prevDown[b];
        if (!m_chordSuppressActive && out.pressed[b] && out.firstCaptureButton == PadButton::None) {
            out.firstCaptureButton = static_cast<PadButton>(b);
        }
        m_prevDown[b] = out.down[b];
    }

    if (m_chordSuppressActive) {
        // Prevent Start+Back from leaking button presses into gameplay or capture slots.
        out.down.fill(false);
        out.pressed.fill(false);
        out.firstCaptureButton = PadButton::None;
    }

    // Smooth cubic virtual cursor curve.
    if (m_leftPoints) { rx = lx; ry = ly; }
    const float clampedDt = std::clamp(dtSec, 0.0f, 0.1f);
    const float rMag = std::clamp(std::sqrt(rx * rx + ry * ry), 0.0f, 1.0f);
    if (rMag > 0.0f && clampedDt > 0.0f) {
        const float speed = m_speed * kCursorMaxSpeedPxPerSec * rMag * rMag * rMag;
        m_cursorAccumX += (rx / rMag) * speed * clampedDt;
        m_cursorAccumY += (-ry / rMag) * speed * clampedDt;
        const float stepX = std::trunc(m_cursorAccumX);
        const float stepY = std::trunc(m_cursorAccumY);
        m_cursorAccumX -= stepX;
        m_cursorAccumY -= stepY;
        out.cursorDx = stepX;
        out.cursorDy = stepY;
    } else {
        m_cursorAccumX = 0.0f;
        m_cursorAccumY = 0.0f;
    }

    // Menu navigation events with repeat on held D-Pad / L-Stick.
    if (menuOpen && !m_chordSuppressActive) {
        const bool upDown = out.down[static_cast<size_t>(PadButton::DPadUp)] || out.down[static_cast<size_t>(PadButton::LStickUp)];
        const bool downDown = out.down[static_cast<size_t>(PadButton::DPadDown)] || out.down[static_cast<size_t>(PadButton::LStickDown)];
        const bool leftDown = out.down[static_cast<size_t>(PadButton::DPadLeft)] || out.down[static_cast<size_t>(PadButton::LStickLeft)];
        const bool rightDown = out.down[static_cast<size_t>(PadButton::DPadRight)] || out.down[static_cast<size_t>(PadButton::LStickRight)];
        PadNavEvent curDir = PadNavEvent::None;
        if (upDown) curDir = PadNavEvent::Up;
        else if (downDown) curDir = PadNavEvent::Down;
        else if (leftDown) curDir = PadNavEvent::Left;
        else if (rightDown) curDir = PadNavEvent::Right;

        if (curDir != PadNavEvent::None) {
            if (curDir != m_navRepeatDir) {
                push_nav(out, curDir);
                m_navRepeatDir = curDir;
                m_navRepeatMs = nowMs + 380u;
            } else if (nowMs >= m_navRepeatMs) {
                push_nav(out, curDir);
                m_navRepeatMs = nowMs + 95u;
            }
        } else {
            m_navRepeatDir = PadNavEvent::None;
        }

        if (out.pressed[static_cast<size_t>(PadButton::LB)]) push_nav(out, PadNavEvent::PrevTab);
        if (out.pressed[static_cast<size_t>(PadButton::RB)]) push_nav(out, PadNavEvent::NextTab);
        if (out.pressed[static_cast<size_t>(PadButton::A)]) push_nav(out, PadNavEvent::Confirm);
        if (out.pressed[static_cast<size_t>(PadButton::X)]) push_nav(out, PadNavEvent::Clear);
        if (out.pressed[static_cast<size_t>(PadButton::B)]) push_nav(out, PadNavEvent::Cancel);
    } else {
        m_navRepeatDir = PadNavEvent::None;
    }

    for (size_t b = 1; b < static_cast<size_t>(PadButton::Count); ++b) {
        m_withheld[b] = m_prevDown[b] && (menuOpen || m_withheld[b]);
        if (m_withheld[b]) out.down[b] = false;
    }
    return out;
}

} // namespace mod_common
