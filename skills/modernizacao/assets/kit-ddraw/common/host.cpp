// What any game shares: window, picture, keyboard, mouse, gamepad, disc, registry, clock and test screenshots.
// What belongs to one game is in <game>/src/game.cpp.
#include "host.h"

#include "autosave.h"
#include "config.h"
#include "dinput_com.h"
#include "disc.h"
#include "game_window.h"
#include "hooks.h"
#include "iat_hook.h"
#include "menu.h"
#include "png_writer.h"
#include "presenter.h"
#include "runtime_util.h"
#include "sony_pad.h"
#include "sound.h"

#include <mmsystem.h>
#include <shlobj.h>
#include <windowsx.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

namespace mod {
namespace {

constexpr UINT WM_MOD_SHOT = WM_APP + 0x77; // scripts/jogar.py asks for a PNG of the game's own frame
constexpr UINT WM_MOD_TIMER = WM_APP + 0x78; // wp: which, lp: after how long
constexpr UINT WM_MOD_REMAKE = WM_APP + 0x79; // Presenter::remake()
constexpr UINT WM_MOD_GAMEKEY = WM_APP + 0x7A; // wp: a key of kGame.messageKeys, lp: the one of its WM_KEYDOWN or WM_KEYUP
constexpr LPARAM kFirstActivation = 0x4D4F44; // marks the WM_ACTIVATEAPP this DLL sends itself
constexpr UINT_PTR kQuickTimer = 0x4D4F4401, kNoticeTimer = 0x4D4F4402, kShotTimer = 0x4D4F4403, kPhotoTimer = 0x4D4F4404, kMenuTimer = 0x4D4F4405;
constexpr int kW = 640, kH = 480;

Config g_cfg;
Menu g_menu(g_cfg);
Presenter g_presenter(g_cfg);
// Some games may draw in one thread and get the messages of the window in another; the menu and the picture belong to both. Never
// held while the window changes size: it answers in its own thread.
std::recursive_mutex g_screen;
bool g_presenting = false;
bool g_isHost = false;
HMODULE g_self = nullptr;
std::wstring g_dirW;
std::wstring g_dataDir;               // where the choices of the player are written: beside the game, or in %LOCALAPPDATA%
std::atomic<int> g_writing{0};        // photos and automatic saves on their way to the disc
std::once_flag g_configOnce;
HWND g_hwnd = nullptr;
WNDPROC g_origWndProc = nullptr;

// Test runs (scripts/jogar.py). The window stays hidden; MOD_OUT=1920x1080 also draws the final picture, to memory, at that
// size. MOD_WINDOW=1 uses the window like a normal run does (jogar.py opens it on a desktop nobody sees).
const bool g_headless = GetEnvironmentVariableA("MOD_HEADLESS", nullptr, 0) != 0;
const bool g_hidden = g_headless && !GetEnvironmentVariableA("MOD_WINDOW", nullptr, 0);
int g_testW = 0, g_testH = 0;
std::vector<uint32_t> g_lastFrame;
int g_shotCount = 0;
bool g_shotAsked = false;
bool g_skipFrame = false;             // only of the thread that draws
std::atomic<DWORD> g_gameThread{0};   // that thread. Only it may read the memory of the game or call its code

bool in_game_thread() { return GetCurrentThreadId() == g_gameThread; }

mod_common::XInputGamepad g_pad;
std::array<bool, static_cast<size_t>(PadButton::Count)> g_padDown{};
ULONGLONG g_lastPadMs = 0;

// Held keys and buttons, from window messages: by virtual key and by DirectInput code. A press shorter than a frame of the
// game counts for kTapMs, because these games ask for the same key several times in one frame.
constexpr ULONGLONG kTapMs = 40;
struct Keys {
    std::array<bool, 256> down{};
    std::array<ULONGLONG, 256> since{};
    void set(uint8_t k, bool on) {
        if (on && !down[k]) since[k] = GetTickCount64();
        down[k] = on;
    }
    bool held(uint8_t k) const { return down[k] || GetTickCount64() - since[k] < kTapMs; }
    void clear() { down.fill(false); since.fill(0); }
};
Keys g_key, g_dik;
std::array<bool, 256> g_menuKeys{};   // pressed while the menu was open: the game sees neither that press nor its end
int g_mouseX = kW / 2, g_mouseY = kH / 2, g_clientX = -1, g_clientY = -1;

std::wstring ini_path() { return g_dataDir + L"\\mod_config.ini"; }

std::wstring env_text(const wchar_t* name) {
    wchar_t v[MAX_PATH] = {};
    return GetEnvironmentVariableW(name, v, MAX_PATH) < MAX_PATH ? v : L"";
}

// A window of Windows, in its own thread: the game goes on, and this may be called while Windows still loads the DLL. text: a constant.
void tell(const wchar_t* text) {
    RuntimeLogger::instance().logf("Message: %s", wide_to_utf8(text).c_str());
    if (g_headless) return;
    std::thread([text] { MessageBoxW(nullptr, text, utf8_to_wstring(kGameTitle).c_str(), MB_ICONWARNING | MB_SETFOREGROUND | MB_TOPMOST); }).detach();
}

void open_log() {
    constexpr wchar_t name[] = L"\\mod_runtime.log";
    g_dataDir = g_dirW;
    if (RuntimeLogger::instance().set_log_path(g_dirW + name)) return;
    const std::wstring own = env_text(L"LOCALAPPDATA") + L"\\" + utf8_to_wstring(kGameTitle);
    CreateDirectoryW(own.c_str(), nullptr);
    if (RuntimeLogger::instance().set_log_path(own + name)) g_dataDir = own;
    RuntimeLogger::instance().logf("The folder of the game cannot be written: settings go beside this file");
}

void apply_sound() { sound::set(g_cfg.musicVolume, g_cfg.effectsVolume, g_cfg.soundBehind); }

void ensure_config() {
    std::call_once(g_configOnce, [] {
        mod_common::g_secondMenuKey = kGame.secondMenuKey;
        open_log();
        RuntimeLogger::instance().install_crash_logger();
        const bool fresh = GetFileAttributesW(ini_path().c_str()) == INVALID_FILE_ATTRIBUTES;
        if (fresh) size_first_window(g_cfg);
        else g_cfg = load_config(ini_path());
        if (!g_headless) RuntimeLogger::instance().set_crash_message(L"The game stopped because of an error. The details are in " + RuntimeLogger::instance().log_path());
        if (fresh) save_config(ini_path(), g_cfg);
        char size[32] = {};
        if (g_hidden && GetEnvironmentVariableA("MOD_OUT", size, sizeof(size))) std::sscanf(size, "%dx%d", &g_testW, &g_testH);
        std::wstring folder = g_headless ? env_text(L"MOD_DISC") : L"";
        if (folder.empty()) folder = utf8_to_wstring(g_cfg.discFolder);
        if (folder.empty()) folder = L"DISC";
        if (folder.find(L':') == std::wstring::npos && folder[0] != L'\\') folder = g_dirW + L"\\" + folder;
        if (kGame.discLabel && kGame.discFile) disc::mount(folder, kGame.discLabel, utf8_to_wstring(kGame.discFile));
        RuntimeLogger::instance().logf("Disc: %s (%c:)", wide_to_utf8(folder).c_str(), disc::letter() ? disc::letter() : '-');
    });
}

// ---------------------------------------------------------------- window

void start_timer(UINT_PTR which, UINT ms) { PostMessageA(g_hwnd, WM_MOD_TIMER, which, ms); } // only the thread of the window can

bool g_lookAsked = false;              // from another thread: the look of the game is read with its next picture

void size_menu() {
    const std::lock_guard lock(g_screen);
    if (!in_game_thread()) g_lookAsked = true;
    else if (MenuTheme t; !g_menu.is_open() && kGame.theme && kGame.theme(t)) g_menu.set_theme(std::move(t)); // the notices wear it too
    const RealPixels real;
    RECT client{0, 0, g_testW, g_testH};
    if (!g_testW) GetClientRect(g_hwnd, &client);
    const SIZE most = largest_window(g_hwnd);
    g_menu.set_screen(client.right, client.bottom, most.cx, most.cy, window_dpi(g_hwnd));
}

void apply_window() { if (!g_hidden && g_hwnd) place_window(g_hwnd, g_cfg); }

Menu::Features g_can;

// Whether the monitor of the window has HDR on. Not while the window is being dragged: it takes a while.
void follow_hdr() {
    const bool on = g_headless ? GetEnvironmentVariableA("MOD_HDR", nullptr, 0) != 0 : hdr_on(g_hwnd); // the tests have no monitor
    const std::lock_guard lock(g_screen);
    if (on != g_can.hdr) RuntimeLogger::instance().logf("HDR of the monitor: %s", on ? "on" : "off");
    g_can.hdr = on;
    g_menu.set_features(g_can);
    g_presenter.set_hdr_screen(on);
    if (g_presenting) g_presenter.draw();                // here, in the thread of the window: it may change what the window is made of
}

void ensure_presenter() {
    if (g_presenting || !g_hwnd || (g_hidden && !g_testW)) return;
    const RealPixels real;
    RECT rc{0, 0, g_testW, g_testH};
    if (!g_hidden) GetClientRect(g_hwnd, &rc);
    follow_hdr();
    g_presenter.set_window(g_hwnd, WM_MOD_REMAKE);
    g_presenter.init(g_hidden ? nullptr : g_hwnd, std::max<int>(1, rc.right), std::max<int>(1, rc.bottom)); // if it fails, it keeps trying
    g_presenting = true;
}

// ---------------------------------------------------------------- settings menu (Home, F1 in some games, or Back+Start)

std::wstring g_notice;                // a short line, for a moment
bool g_fastShown = false;

void refresh_menu() {
    if (!g_presenting) return;
    const std::lock_guard lock(g_screen);
    const RECT c = g_menu.card();
    if (g_menu.is_open()) g_presenter.set_menu(&g_menu.render(), c.left, c.top, c.right - c.left, c.bottom - c.top);
    else if (!g_notice.empty() || g_fastShown) {
        SIZE size{};
        const auto& pixels = g_menu.render_note(!g_notice.empty() ? g_notice : L"\u00BB " + std::to_wstring(g_cfg.fastSpeed) + L"x", size);
        const int left = !g_notice.empty() ? (c.left + c.right - size.cx) / 2 : c.left + c.right - size.cx - c.left / 8 - 8;
        g_presenter.set_menu(&pixels, left, std::max<int>(8, (c.top + c.bottom) / 40), size.cx, size.cy);
    } else g_presenter.set_menu(nullptr, 0, 0, 0, 0);
    g_presenter.draw();
}

void release_keys() {
    g_key.clear();
    g_dik.clear();
}

constexpr ULONGLONG kQuickMs = 500;   // a step to the next square ends well before this
Quick g_quick = Quick::None;
ULONGLONG g_quickSince = 0;
Autosave g_chosen;                    // of Quick::Auto

void ask_quick(Quick q) {
    g_quick = q;
    g_quickSince = GetTickCount64();
    start_timer(kQuickTimer, kQuickMs);
}

template <typename Input> void use_menu(Input input) {
    std::unique_lock lock(g_screen);
    const auto before = std::array{static_cast<int>(g_cfg.fullscreen), g_cfg.windowW, g_cfg.windowH};
    if (input()) {
        if (before != std::array{static_cast<int>(g_cfg.fullscreen), g_cfg.windowW, g_cfg.windowH}) {
            lock.unlock();
            apply_window();
            lock.lock();
        }
        apply_sound();
        const bool saved = save_config(ini_path(), g_cfg);
        g_menu.set_saved(saved);
        if (!saved) show_notice(L"The choice could not be saved: the folder of the game does not allow it"); // the menu says it by itself
    }
    if (const Autosave* s = g_menu.take_chosen()) {
        g_chosen = *s;
        g_menu.toggle();
        release_keys();
        ask_quick(Quick::Auto);
    }
    refresh_menu();
}

std::wstring autosave_folder() { return kGame.save_folder() + L"mod_autosave\\"; }

bool g_menuAsked = false;              // from the thread of the window: it opens with the next picture of the game, which gives its look and the saves

void toggle_menu(bool waited = false) {
    const std::lock_guard lock(g_screen);
    if (!g_menu.is_open() && !in_game_thread() && !waited) {
        g_menuAsked = true;
        return start_timer(kMenuTimer, 200);
    }
    g_menuAsked = false;
    size_menu();
    if (!g_menu.is_open() && in_game_thread() && kGame.save_folder) g_menu.set_saves(read_autosaves(autosave_folder())); // if no picture came, they stay as they were
    g_menu.toggle();
    release_keys();
    refresh_menu();
}

// ---------------------------------------------------------------- input state

uint8_t message_vk(WPARAM wp, LPARAM lp) {
    const UINT scan = (lp >> 16) & 0xFF;
    const bool ext = lp & (1 << 24);
    if (wp == VK_PROCESSKEY) return static_cast<uint8_t>(MapVirtualKeyW(ext ? 0xE000 | scan : scan, MAPVK_VSC_TO_VK_EX)); // an IME took it
    if (wp == VK_SHIFT) return scan == MapVirtualKeyW(VK_RSHIFT, MAPVK_VK_TO_VSC) ? VK_RSHIFT : VK_LSHIFT;
    if (wp == VK_CONTROL) return ext ? VK_RCONTROL : VK_LCONTROL;
    if (wp == VK_MENU) return ext ? VK_RMENU : VK_LMENU;
    return static_cast<uint8_t>(wp);
}

bool raw_down(int vk) {
    switch (vk) { // the menu binds either key of the pair
        case VK_SHIFT: return g_key.held(VK_LSHIFT) || g_key.held(VK_RSHIFT);
        case VK_CONTROL: return g_key.held(VK_LCONTROL) || g_key.held(VK_RCONTROL);
        case VK_MENU: return g_key.held(VK_LMENU) || g_key.held(VK_RMENU);
        default: return vk > 0 && vk < 256 && g_key.held(static_cast<uint8_t>(vk));
    }
}

int action_of(int vk) {
    for (int a = 0; a < kActionCount; ++a) if (kActions[a].origVk == vk) return a;
    return -1;
}

// What the game sees for one of its keys, through the controls the player chose.
bool action_down(int vk) {
    const int a = action_of(vk);
    if (a < 0) return raw_down(vk);
    const auto& slot = g_cfg.controls.slots[a];
    for (const uint16_t k : slot.keys) if (raw_down(k)) return true;
    for (const PadButton p : slot.pads) if (p != PadButton::None && g_padDown[static_cast<size_t>(p)]) return true;
    return false;
}

void set_key(WPARAM wp, LPARAM lp, bool down) {
    g_key.set(message_vk(wp, lp), down);
    g_dik.set(static_cast<uint8_t>((lp >> 16 & 0x7F) | (lp & (1 << 24) ? 0x80 : 0)), down);
}

constexpr int action_key(std::string_view id) {
    for (const auto& a : kActions) if (id == a.id) return a.origVk;
    return 0;
}
constexpr int kQuickKeys[] = {0, action_key("quick_save"), action_key("quick_load")}; // by Quick

constexpr int kFastKey = action_key("speed");
bool g_fastOn = false;                // by a press, when the key does not have to be held

bool hurrying() { return kGame.may_hurry && kFastKey && !g_menu.is_open() && (g_cfg.fastHold ? action_down(kFastKey) : g_fastOn) && kGame.may_hurry(); }

enum class Photo { None, Screen, Clean }; // Clean: without the interface
constexpr int kPhotoKeys[] = {0, action_key("photo"), action_key("photo_clean")};
Photo g_photo = Photo::None;          // taken with the next picture of the game, or a little later if it has none

void watch_photo() {
    static bool was[std::size(kPhotoKeys)];
    for (size_t p = 1; p < std::size(kPhotoKeys); ++p) {
        const bool now = kPhotoKeys[p] && !g_menu.is_open() && action_down(kPhotoKeys[p]);
        if (now && !was[p]) {
            g_photo = static_cast<Photo>(p);
            start_timer(kPhotoTimer, 300);
        }
        was[p] = now;
    }
}

void watch_fast() {
    static bool was = false;
    const bool now = kFastKey && !g_menu.is_open() && action_down(kFastKey);
    if (now && !was) g_fastOn = !g_fastOn;
    was = now;
}

bool is_message_key(WPARAM vk) { return kGame.messageKeys && vk && vk < 256 && std::strchr(kGame.messageKeys, static_cast<int>(vk)); }

// The keys of kGame.messageKeys, as the player chose them, with the repetition of a keyboard.
void watch_message_keys() {
    static std::array<ULONGLONG, 256> next{};            // 0: up
    const ULONGLONG now = GetTickCount64();
    for (const char* k = kGame.messageKeys; k && *k; ++k) {
        const auto vk = static_cast<uint8_t>(*k);
        const LPARAM scan = static_cast<LPARAM>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC)) << 16 | (vk >= VK_PRIOR && vk <= VK_DOWN ? 1 << 24 : 0) | 1;
        const bool down = !g_menu.is_open() && action_down(vk);
        if (down && now >= next[vk]) {
            PostMessageA(g_hwnd, WM_MOD_GAMEKEY, vk, scan | (next[vk] ? 1 << 30 : 0));
            next[vk] = now + (next[vk] ? 33 : 400);
        } else if (!down && std::exchange(next[vk], 0)) PostMessageA(g_hwnd, WM_MOD_GAMEKEY, vk, scan | static_cast<LPARAM>(0xC0000000));
    }
}

void watch_quick() {
    const std::lock_guard lock(g_screen);
    watch_message_keys();
    watch_fast();
    watch_photo();
    static bool was[std::size(kQuickKeys)];
    for (size_t q = 1; q < std::size(kQuickKeys); ++q) {
        const bool now = kQuickKeys[q] && !g_menu.is_open() && action_down(kQuickKeys[q]);
        if (now && !was[q]) ask_quick(static_cast<Quick>(q));
        was[q] = now;
    }
}

void move_pointer(int x, int y) {
    g_mouseX = std::clamp(x, 0, kW - 1);
    g_mouseY = std::clamp(y, 0, kH - 1);
}

// Tests: MOD_PAD names a file with the held buttons (XINPUT_GAMEPAD bits, hexadecimal), the left stick (x y) and, if it is one of Sony, a 1.
int g_testSony = 0;
DWORD WINAPI Test_GetPad(DWORD slot, mod_common::XInputStateData* state) {
    char path[MAX_PATH] = {};
    unsigned buttons = 0;
    int x = 0, y = 0;
    GetEnvironmentVariableA("MOD_PAD", path, sizeof(path));
    FILE* f = slot == 0 ? std::fopen(path, "r") : nullptr;
    if (!f) return ERROR_DEVICE_NOT_CONNECTED;
    const bool ok = std::fscanf(f, "%x %d %d %d", &buttons, &x, &y, &g_testSony) >= 1;
    std::fclose(f);
    state->gamepad.wButtons = static_cast<uint16_t>(buttons);
    state->gamepad.sThumbLX = static_cast<int16_t>(x);
    state->gamepad.sThumbLY = static_cast<int16_t>(y);
    return ok ? ERROR_SUCCESS : ERROR_DEVICE_NOT_CONNECTED;
}

void poll_pad() {
    watch_quick();
    static const bool active = [] {
        if (g_headless && !GetEnvironmentVariableA("MOD_PAD", nullptr, 0)) return false;
        if (g_headless) g_pad.set_get_state_fn_for_tests(&Test_GetPad);
        g_pad.set_pointer_stick(kLeftStickPoints);
        return true;
    }();
    const ULONGLONG now = GetTickCount64();
    if (!active || now - g_lastPadMs < 8) return; // asked for many times in each frame
    if (!g_headless && GetForegroundWindow() != g_hwnd) { // the gamepad belongs to the program in front
        g_padDown.fill(false);
        return;
    }
    const float dt = g_lastPadMs ? std::min<ULONGLONG>(now - g_lastPadMs, 100) / 1000.0f : 0.016f;
    g_lastPadMs = now;
    static bool connected = false;
    g_pad.set_stick(g_cfg.stickDeadzone, g_cfg.pointerSpeed);
    const auto out = g_pad.poll(now, dt, g_menu.is_open());
    g_padDown = out.down;
    g_menu.set_gamepad(out.connected, out.sony || g_testSony);
    if (out.toggleMenuChord || (kGame.startOpensMenu && !g_menu.is_open() && out.pressed[static_cast<size_t>(PadButton::Start)])) return toggle_menu();
    if (!g_menu.is_open()) {
        // the stick's speed is in points of a 1080-line screen
        static float x = 0, y = 0;
        x += out.cursorDx * kH / 1080;
        y += out.cursorDy * kH / 1080;
        const int dx = static_cast<int>(x), dy = static_cast<int>(y);
        x -= dx;
        y -= dy;
        if (dx || dy) move_pointer(g_mouseX + dx, g_mouseY + dy);
    } else if (g_menu.capturing_pad() && out.firstCaptureButton != PadButton::None) {
        use_menu([&] { return g_menu.on_pad_button(out.firstCaptureButton); });
    } else if (out.navCount || connected != out.connected) {
        use_menu([&] {
            bool changed = false;
            for (size_t i = 0; i < out.navCount; ++i) changed |= g_menu.on_nav(out.navEvents[i]);
            return changed;
        });
    }
    connected = out.connected;
}

int vk_of_dik(int dik) {
    static const auto table = [] {
        std::array<uint8_t, 256> t{};
        for (int d = 1; d < 256; ++d) {
            if (d >= 0x47 && d <= 0x53 && d != 0x4A && d != 0x4E) continue; // the numbers on the right: never the arrows of the player's controls
            const UINT vk = MapVirtualKeyW(d & 0x80 ? 0xE000u | (d & 0x7F) : static_cast<UINT>(d), MAPVK_VSC_TO_VK_EX);
            t[d] = static_cast<uint8_t>(vk == VK_LSHIFT || vk == VK_RSHIFT ? VK_SHIFT : vk == VK_LCONTROL || vk == VK_RCONTROL ? VK_CONTROL : vk == VK_LMENU || vk == VK_RMENU ? VK_MENU : vk);
        }
        return t;
    }();
    return table[dik];
}

void read_keyboard(uint8_t (&keys)[256]) {
    poll_pad();
    if (g_menu.is_open()) return;
    for (int d = 1; d < 256; ++d) {
        const int vk = vk_of_dik(d);
        keys[d] = (vk && action_of(vk) >= 0 ? action_down(vk) : g_dik.held(static_cast<uint8_t>(d))) ? 0x80 : 0;
    }
}

int g_seenX = kW / 2, g_seenY = kH / 2; // where the pointer was when the game last asked how far the mouse went

void read_mouse(MouseMove& out) {
    poll_pad();
    out.x = g_mouseX - g_seenX;
    out.y = g_mouseY - g_seenY;
    g_seenX = g_mouseX;
    g_seenY = g_mouseY;
    if (g_menu.is_open()) return;
    constexpr int vks[] = {VK_LBUTTON, VK_RBUTTON, VK_MBUTTON};
    for (int i = 0; i < 3; ++i) out.buttons[i] = action_down(vks[i]) ? 0x80 : 0;
}

HRESULT WINAPI Hook_DirectInputCreateA(HINSTANCE, DWORD, void** out, IUnknown*) { return create_dinput({&read_keyboard, &read_mouse}, out); }

SHORT WINAPI Hook_GetAsyncKeyState(int vk) {
    poll_pad();
    return !g_menu.is_open() && action_down(vk) ? static_cast<SHORT>(0x8000) : 0;
}

// Some games press and release keys for the whole of Windows to tidy up after themselves: only their own keyboard hears it.
void WINAPI Hook_keybd_event(BYTE vk, BYTE scan, DWORD flags, ULONG_PTR) {
    set_key(vk, static_cast<LPARAM>(scan) << 16 | (flags & KEYEVENTF_EXTENDEDKEY ? 1 << 24 : 0), !(flags & KEYEVENTF_KEYUP));
}

UINT WINAPI Hook_joyGetNumDevs() { return 0; } // the gamepad acts as keys, through the player's controls
MMRESULT WINAPI Hook_joyGetPosEx(UINT, LPJOYINFOEX) { return JOYERR_UNPLUGGED; }
MMRESULT WINAPI Hook_joyGetPos(UINT, LPJOYINFO) { return JOYERR_UNPLUGGED; }
MMRESULT WINAPI Hook_joyGetDevCapsA(UINT_PTR, LPJOYCAPSA, UINT) { return JOYERR_UNPLUGGED; }

BOOL WINAPI Hook_GetCursorPos(LPPOINT p) {
    poll_pad();
    *p = {g_mouseX, g_mouseY};
    return TRUE;
}

BOOL WINAPI Hook_SetCursorPos(int x, int y) {
    const int wasX = g_mouseX, wasY = g_mouseY;
    move_pointer(x, y);
    g_seenX += g_mouseX - wasX; // where a game puts the pointer is not the mouse moving
    g_seenY += g_mouseY - wasY;
    if (g_headless || !g_presenting || GetForegroundWindow() != g_hwnd) return TRUE;
    const RealPixels real;
    const Placement p = [] { const std::lock_guard lock(g_screen); return g_presenter.placement(); }();
    POINT at{std::lround(p.x + (g_mouseX + 0.5f - p.srcX) * p.w / p.srcW), std::lround(p.y + (g_mouseY + 0.5f) * p.h / kH)};
    g_clientX = at.x; // the move it causes is not hers
    g_clientY = at.y;
    ClientToScreen(g_hwnd, &at);
    return SetCursorPos(at.x, at.y);
}

// For the game the screen is the 640x480 picture, and their window covers it.
BOOL WINAPI Hook_ClientToScreen(HWND hwnd, LPPOINT p) { return hwnd == g_hwnd ? TRUE : ClientToScreen(hwnd, p); }
BOOL WINAPI Hook_ScreenToClient(HWND hwnd, LPPOINT p) { return hwnd == g_hwnd ? TRUE : ScreenToClient(hwnd, p); }
BOOL WINAPI Hook_GetClientRect(HWND hwnd, LPRECT r) { return hwnd == g_hwnd ? SetRect(r, 0, 0, kW, kH) : GetClientRect(hwnd, r); }
BOOL WINAPI Hook_GetWindowRect(HWND hwnd, LPRECT r) { return hwnd == g_hwnd ? SetRect(r, 0, 0, kW, kH) : GetWindowRect(hwnd, r); }
int WINAPI Hook_GetSystemMetrics(int index) { return index == SM_CXSCREEN ? kW : index == SM_CYSCREEN ? kH : GetSystemMetrics(index); }

// Some games ask whether the screen has a palette before they make one.
int WINAPI Hook_GetDeviceCaps(HDC dc, int index) {
    const bool palette = g_displayBits == 8;
    if (index == BITSPIXEL) return g_displayBits;
    if (index == RASTERCAPS) return GetDeviceCaps(dc, index) | (palette ? RC_PALETTE : 0);
    if (index == SIZEPALETTE && palette) return 256;
    return GetDeviceCaps(dc, index);
}

UINT WINAPI Hook_GetSystemPaletteEntries(HDC, UINT first, UINT n, LPPALETTEENTRY out) {
    for (UINT i = 0; out && i < n; ++i) out[i] = first + i == 255 ? PALETTEENTRY{255, 255, 255, 0} : PALETTEENTRY{};
    return n;
}

// ---------------------------------------------------------------- window messages

// MOD_LAYERS=1: each photo also leaves layers.png (scenery green, windows blue, figures and the unknown red), scenery.png and
// plain.png, the same final picture without the filters of the layers.
const bool g_showLayers = g_headless && GetEnvironmentVariableA("MOD_LAYERS", nullptr, 0) != 0;
std::vector<uint32_t> g_layerShot[2];

void paint_layers(const uint32_t* bgra, const uint8_t* owner, const uint32_t* scenery) {
    constexpr int kShift[] = {16, 8, 0};
    auto& [layers, alone] = g_layerShot;
    layers.assign(bgra, bgra + kW * kH);
    for (int i = 0; i < kW * kH; ++i) layers[i] = 0xFF000000u | (bgra[i] >> 1 & 0x7F7F7F) | 0x80u << kShift[owner ? owner[i] : 0];
    alone.assign(scenery, scenery + kW * kH);
    if (!owner) alone.clear();
}

void save_shot() {
    g_shotAsked = false;
    const std::wstring dir = env_text(L"MOD_SHOT_DIR");
    if (g_lastFrame.empty() || dir.empty()) return;
    save_png(dir + L"\\raw.png", kW, kH, reinterpret_cast<const uint8_t*>(g_lastFrame.data())); // what the game drew, to compare
    if (!g_layerShot[0].empty()) save_png(dir + L"\\layers.png", kW, kH, reinterpret_cast<const uint8_t*>(g_layerShot[0].data()));
    if (!g_layerShot[1].empty()) save_png(dir + L"\\scenery.png", kW, kH, reinterpret_cast<const uint8_t*>(g_layerShot[1].data()));
    if (g_showLayers && g_presenting) {
        std::vector<uint8_t> plain;
        int w = 0, h = 0;
        const auto on = std::pair{std::exchange(g_cfg.textures, LayerFilter::Same), std::exchange(g_cfg.interfaceFilter, LayerFilter::Same)};
        if (g_presenter.capture(plain, w, h)) save_png(dir + L"\\plain.png", w, h, plain.data());
        std::tie(g_cfg.textures, g_cfg.interfaceFilter) = on;
    }
    std::vector<uint8_t> bgra(reinterpret_cast<const uint8_t*>(g_lastFrame.data()), reinterpret_cast<const uint8_t*>(g_lastFrame.data() + g_lastFrame.size()));
    int w = kW, h = kH;
    if (g_presenting) g_presenter.capture(bgra, w, h);
    save_png(dir + L"\\frame_" + std::to_wstring(g_shotCount++) + L".png", w, h, bgra.data());
}

void show_film(const Film& f) {
    constexpr int kMostW = 864;          // of a picture of the presenter
    static const std::vector<uint32_t> ground(kMostW * kH, 0xFF000000);
    static std::vector<uint32_t> picture;
    const float aspect = std::clamp(g_presenter.aspect(), static_cast<float>(kW) / kH, static_cast<float>(kMostW) / kH);
    const SIZE size = film_size(f.w, f.h, aspect);
    const uint32_t light = static_cast<uint32_t>(std::lround(std::clamp(f.light, 0.0f, 1.0f) * 256));
    picture.assign(static_cast<size_t>(size.cx) * size.cy, 0xFF000000);
    for (int y = 0; y < f.h; ++y) {
        const uint32_t* from = f.bgra + static_cast<size_t>(y) * f.w;
        std::transform(from, from + f.w, &picture[static_cast<size_t>((size.cy - f.h) / 2 + y) * size.cx + (size.cx - f.w) / 2],
                       [light](uint32_t c) { return 0xFF000000 | ((c & 0xFF00FF) * light >> 8 & 0xFF00FF) | ((c & 0x00FF00) * light >> 8 & 0x00FF00); });
    }
    g_presenter.set_layer(picture.data(), size.cx, size.cy, {0, 0, size.cx, size.cy});
    g_presenter.submit(ground.data(), static_cast<int>(std::lround(kH * aspect)));
}

void show_frame(const uint32_t* bgra) {
    g_lastFrame.assign(bgra, bgra + kW * kH);
    if (Film f; g_presenting && kGame.film && kGame.film(f)) return show_film(f);
    if (kGame.owners && ((g_presenting && g_presenter.wants_owners()) || g_showLayers)) {
        static uint8_t owner[kW * kH];
        static uint32_t scenery[kW * kH];
        const bool known = kGame.owners(owner, scenery);
        if (g_showLayers) paint_layers(bgra, known ? owner : nullptr, scenery);
        if (known && g_presenting) g_presenter.set_owners(owner, kW, scenery);
    }
    if (!g_presenting) return;
    if (!kGame.text || !g_cfg.hdText) return g_presenter.submit(bgra, kW);
    static std::vector<uint32_t> frame;
    static std::vector<uint8_t> hidden;
    frame.assign(bgra, bgra + kW * kH);
    hd::Look look = *kGame.text;
    look.face = utf8_to_wstring(g_cfg.textFont);
    look.baseline += (g_cfg.textSize - 1) * look.em * 0.35f; // grows up and down
    look.em *= g_cfg.textSize;
    hd::set_look(look);
    auto texts = hd::compose({g_framePoints.at, g_framePoints.pitch, g_displayBits == 8 ? 1 : 2}, frame.data(), g_presenter.text_scale(), frame_color, hidden);
    if (kGame.labels) kGame.labels(frame.data(), g_presenter.text_scale(), look, texts);
    g_presenter.submit(frame.data(), kW, std::move(texts), hidden.data());
}

std::wstring photo_folder() {
    if (g_headless) return g_dirW + L"\\photos";
    PWSTR pictures = nullptr;
    const std::wstring folder = SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Pictures, KF_FLAG_CREATE, nullptr, &pictures)) ? std::wstring(pictures) + L"\\" + utf8_to_wstring(kGameTitle) : g_dirW + L"\\photos";
    CoTaskMemFree(pictures);
    return folder;
}

// What is on the screen, at its size, without what this DLL writes over it. The file is made by another thread.
void take_photo() {
    const Photo asked = std::exchange(g_photo, Photo::None);
    if (asked == Photo::None || g_lastFrame.empty() || !g_presenting) return;
    LARGE_INTEGER from{}, to{}, second{};
    QueryPerformanceCounter(&from);
    std::vector<uint32_t> frame = g_lastFrame;
    RECT part{0, 0, kW, kH};
    const bool clean = asked == Photo::Clean;
    if (clean) {
        if (!in_game_thread() || !kGame.without_interface || !kGame.without_interface(frame.data(), part)) return show_notice(L"No photo without the interface right now");
        if (kGame.owners && g_presenter.wants_owners()) {
            static uint8_t owner[kW * kH];
            static uint32_t scenery[kW * kH];
            if (kGame.owners(owner, scenery)) {
                for (size_t i = 0; i < frame.size(); ++i) if (frame[i] != g_lastFrame[i]) owner[i] = Presenter::Figure;
                g_presenter.set_owners(owner, kW, scenery);
            }
        }
        g_presenter.submit(frame.data(), kW, {}, nullptr, false);
    }
    g_presenter.set_menu(nullptr, 0, 0, 0, 0);
    auto copied = g_presenter.copy(g_screen);
    if (clean) show_frame(std::vector(g_lastFrame).data());
    refresh_menu();
    const int w = g_presenter.size().cx, h = g_presenter.size().cy;
    const Placement at = g_presenter.placement();
    const auto across = [&](LONG x) { return std::clamp(static_cast<int>(std::lround(at.x + (x - at.srcX) * at.w / at.srcW)), 0, w); };
    const auto down = [&](LONG y) { return std::clamp(static_cast<int>(std::lround(at.y + y * at.h / kH)), 0, h); };
    const RECT cut = clean ? RECT{across(part.left), down(part.top), across(part.right), down(part.bottom)} : RECT{0, 0, w, h};
    QueryPerformanceCounter(&to);
    QueryPerformanceFrequency(&second);
    RuntimeLogger::instance().logf("Photo: %dx%d, the game waited %d us", static_cast<int>(cut.right - cut.left), static_cast<int>(cut.bottom - cut.top), static_cast<int>((to.QuadPart - from.QuadPart) * 1000000 / second.QuadPart));
    ++g_writing;
    std::thread([copied = std::move(copied), w, cut] {
        static std::mutex one;
        const std::lock_guard lock(one);
        const int cw = cut.right - cut.left, ch = cut.bottom - cut.top;
        std::vector<uint8_t> all, rows(static_cast<size_t>(cw) * ch * 4);
        if (!copied(all)) return --g_writing, show_notice(L"The photo could not be taken");
        for (int y = 0; y < ch; ++y) std::memcpy(&rows[static_cast<size_t>(y) * cw * 4], &all[(static_cast<size_t>(cut.top + y) * w + cut.left) * 4], static_cast<size_t>(cw) * 4);
        const std::wstring folder = photo_folder();
        CreateDirectoryW(folder.c_str(), nullptr);
        SYSTEMTIME t{};
        GetLocalTime(&t);
        wchar_t name[64] = {};
        std::swprintf(name, std::size(name), L"\\%04d-%02d-%02d %02d-%02d-%02d.%03d.png", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds);
        const bool done = save_png(folder + name, cw, ch, rows.data());
        --g_writing;
        show_notice(done ? (L"Photo saved in " + folder.substr(folder.find_last_of(L'\\', folder.find_last_of(L'\\') - 1) + 1)).c_str() : L"The photo could not be saved");
    }).detach();
}

bool ask_to_quit() {
    return MessageBoxW(g_hwnd, L"Close the game? Anything not saved will be lost.", utf8_to_wstring(kGameTitle).c_str(), MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2) == IDYES;
}

void on_mouse(UINT msg, WPARAM wp, int mx, int my) {
    const bool move = msg == WM_MOUSEMOVE;
    const bool down = msg == WM_LBUTTONDOWN || msg == WM_LBUTTONDBLCLK || msg == WM_RBUTTONDOWN || msg == WM_RBUTTONDBLCLK || msg == WM_MBUTTONDOWN || msg == WM_MBUTTONDBLCLK || msg == WM_XBUTTONDOWN || msg == WM_XBUTTONDBLCLK;
    const uint8_t vk = msg >= WM_XBUTTONDOWN ? (GET_XBUTTON_WPARAM(wp) == XBUTTON1 ? VK_XBUTTON1 : VK_XBUTTON2) : msg >= WM_MBUTTONDOWN ? VK_MBUTTON : msg >= WM_RBUTTONDOWN ? VK_RBUTTON : VK_LBUTTON;
    if (!move && !g_hidden) { if (down) SetCapture(g_hwnd); else ReleaseCapture(); }
    if (g_menu.is_open()) {
        if (!move && !down) return;
        use_menu([&] { return move ? g_menu.on_mouse_move(mx, my, wp & MK_LBUTTON) : g_menu.on_mouse_button(vk, mx, my); });
        return;
    }
    if (mx != g_clientX || my != g_clientY) { // Windows also sends moves when nothing moved
        g_clientX = mx;
        g_clientY = my;
        const std::lock_guard lock(g_screen);
        const POINT at = g_presenting ? to_picture(g_presenter.placement(), mx, my) : POINT{mx, my};
        move_pointer(at.x, at.y);
    }
    if (!move) g_key.set(vk, down);
}

LRESULT CALLBACK Hook_WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_MOD_SHOT: { // the next frame saves it, or the timer when the game stands still. wp 1: the video card is lost before that
            const std::lock_guard lock(g_screen);
            if (g_headless && wp) g_presenter.lose_device_for_tests();
            g_shotAsked = true;
            SetTimer(hwnd, kShotTimer, 700, nullptr);
            return 0;
        }
        case WM_MOD_GAMEKEY: return CallWindowProcA(g_origWndProc, hwnd, lp < 0 ? WM_KEYUP : WM_KEYDOWN, wp, lp);
        case WM_MOD_TIMER: SetTimer(hwnd, wp, static_cast<UINT>(lp), nullptr); return 0;
        case WM_MOD_REMAKE: {
            const std::lock_guard lock(g_screen);
            g_presenter.remake();
            return 0;
        }
        case WM_ERASEBKGND: return 1;
        case WM_SETCURSOR:
            if (LOWORD(lp) != HTCLIENT) return DefWindowProcA(hwnd, msg, wp, lp);
            if (!g_menu.is_open() && kGame.windowsPointer) return CallWindowProcA(g_origWndProc, hwnd, msg, wp, lp);
            SetCursor(g_menu.is_open() ? g_menu.pointer() : nullptr); // the game draws its own
            return TRUE;
        case WM_SIZE:
            if (g_hidden || wp == SIZE_MINIMIZED || !LOWORD(lp) || !HIWORD(lp)) return 0;
            {
                const std::lock_guard lock(g_screen);
                size_menu();
                if (g_presenting) g_presenter.resize(LOWORD(lp), HIWORD(lp));
                if (g_menu.is_open()) refresh_menu();
            }
            return 0;
        case WM_CLOSE:
            if (!g_headless && !ask_to_quit()) return 0;
            DestroyWindow(hwnd); // their WM_DESTROY ends the main loop
            return 0;
        case WM_DESTROY: // from here, or from the Quit of their menus
            closing();
            break;
        case WM_DISPLAYCHANGE:
        case WM_DPICHANGED:
        case WM_EXITSIZEMOVE:
        case WM_MOVE:
            if (g_hidden) return 0;
            if (msg == WM_EXITSIZEMOVE && !g_cfg.fullscreen && !IsZoomed(hwnd) && !IsIconic(hwnd)) { // the size the player dragged is the one that comes back
                const RealPixels real;
                RECT now{};
                GetClientRect(hwnd, &now);
                const std::lock_guard lock(g_screen);
                if (now.right > 0 && now.bottom > 0 && (now.right != g_cfg.windowW || now.bottom != g_cfg.windowH)) {
                    g_cfg.windowW = now.right, g_cfg.windowH = now.bottom;
                    save_config(ini_path(), g_cfg);
                }
            }
            follow_monitor(hwnd, g_cfg);
            if (static HMONITOR last = nullptr; g_presenting && (std::exchange(last, MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)) != MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) || msg == WM_DISPLAYCHANGE)) {
                follow_hdr();
                if (g_menu.is_open()) refresh_menu();
            }
            return 0;
        case WM_INPUT_DEVICE_CHANGE:
        case WM_INPUT:
            mod_common::sony_pads().on_message(msg, wp, lp);
            return DefWindowProcA(hwnd, msg, wp, lp);
        case WM_KILLFOCUS:
            release_keys();
            g_menuKeys.fill(false);
            mod_common::sony_pads().release();
            return 0;
        case WM_NCACTIVATE: // some games darken or stop their picture on this one
        case WM_ACTIVATE:
        case WM_ACTIVATEAPP: // the games stop reading the keyboard when Windows says they are not in front; they get only the first "you are"
            if (msg == WM_ACTIVATEAPP && lp != kFirstActivation) sound::set_front(wp);
            if (msg == WM_ACTIVATEAPP && wp && lp == kFirstActivation) break;
            return DefWindowProcA(hwnd, msg, wp, lp);
        case WM_KEYDOWN:
        case WM_SYSKEYDOWN: {
            if (msg == WM_SYSKEYDOWN && wp == VK_F4) return DefWindowProcA(hwnd, msg, wp, lp);
            const bool first = !(lp & (1 << 30));
            const auto k = static_cast<uint8_t>(wp);
            if (first) g_menuKeys[k] = g_menu.is_open();
            else if (g_menuKeys[k] && !g_menu.is_open()) return 0; // still held after it closed the menu
            if (first && (wp == VK_HOME || (kGame.secondMenuKey && wp == kGame.secondMenuKey))) { g_menuKeys[k] = true; toggle_menu(); return 0; }
            if (first && (wp == VK_F11 || (msg == WM_SYSKEYDOWN && wp == VK_RETURN))) {
                use_menu([] { return g_cfg.fullscreen = !g_cfg.fullscreen, true; });
                return 0;
            }
            if (g_menu.is_open()) {
                use_menu([&] { return g_menu.on_key(static_cast<uint16_t>(wp), GetKeyState(VK_SHIFT) < 0, !first); });
                return 0;
            }
            if (first) set_key(wp, lp, true);
            watch_quick();
            if (is_message_key(wp)) return 0;            // it comes from watch_message_keys
            break;
        }
        case WM_TIMER: {
            if (wp != kQuickTimer && wp != kNoticeTimer && wp != kShotTimer && wp != kPhotoTimer && wp != kMenuTimer) break;
            KillTimer(hwnd, wp);
            const std::lock_guard lock(g_screen);
            if (wp == kShotTimer) {
                if (g_shotAsked) save_shot();
            } else if (wp == kPhotoTimer) {
                take_photo();
            } else if (wp == kMenuTimer) {
                if (g_menuAsked) toggle_menu(true);
            } else if (wp == kNoticeTimer) {
                g_notice.clear();
                if (!g_menu.is_open()) refresh_menu();
            } else if (const Quick q = std::exchange(g_quick, Quick::None); q != Quick::None) {
                show_notice(q == Quick::Save ? L"You cannot save right now" : L"You cannot load right now");
            }
            return 0;
        }
        case WM_KEYUP:
        case WM_SYSKEYUP:
            set_key(wp, lp, false);
            if (std::exchange(g_menuKeys[static_cast<uint8_t>(wp)], false)) return 0; // a key held since before the menu goes up for the game too
            if (is_message_key(wp)) return watch_quick(), 0;
            break;
        case WM_MOUSEWHEEL:
            if (g_menu.is_open()) use_menu([&] { return g_menu.on_wheel(GET_WHEEL_DELTA_WPARAM(wp) > 0 ? -1 : 1); });
            [[fallthrough]];
        case WM_CHAR:
            if (g_menu.is_open() || std::find(g_menuKeys.begin(), g_menuKeys.end(), true) != g_menuKeys.end()) return 0;
            break;
        case WM_MOUSEMOVE:
        case WM_LBUTTONDOWN: case WM_LBUTTONUP: case WM_LBUTTONDBLCLK:
        case WM_RBUTTONDOWN: case WM_RBUTTONUP: case WM_RBUTTONDBLCLK:
        case WM_MBUTTONDOWN: case WM_MBUTTONUP: case WM_MBUTTONDBLCLK:
        case WM_XBUTTONDOWN: case WM_XBUTTONUP: case WM_XBUTTONDBLCLK:
            on_mouse(msg, wp, GET_X_LPARAM(lp), GET_Y_LPARAM(lp));
            if (g_menu.is_open()) return 0;
            lp = MAKELPARAM(g_mouseX, g_mouseY);
            break;
        default: break;
    }
    return CallWindowProcA(g_origWndProc, hwnd, msg, wp, lp);
}

// Without a name in kGame: the first window that is large and not a child. Many games ask for one of the size of the screen; CW_USEDEFAULT counts too.
bool is_game_window(LPCSTR cls, DWORD style, int w, int h) {
    if (kGame.windowClass) return std::strcmp(cls, kGame.windowClass) == 0;
    return !(style & WS_CHILD) && (w == CW_USEDEFAULT || (w >= 320 && h >= 200));
}

HWND WINAPI Hook_CreateWindowExA(DWORD ex, LPCSTR cls, LPCSTR title, DWORD style, int x, int y, int w, int h, HWND parent, HMENU menu, HINSTANCE inst, LPVOID param) {
    const bool named = HIWORD(cls) != 0;
    RuntimeLogger::instance().logf("Window: class %s, %dx%d", named ? cls : "?", w, h);
    if (g_hwnd || !named || !is_game_window(cls, style, w, h)) return CreateWindowExA(ex, cls, title, style, x, y, w, h, parent, menu, inst, param);
    {
        const RealPixels real;
        g_hwnd = CreateWindowExA(WS_EX_APPWINDOW, cls, kGameTitle, WS_POPUP, 0, 0, kW, kH, parent, menu, inst, param);
    }
    if (!g_hwnd) return nullptr;
    apply_sound();                    // not earlier: it loads winmm.dll, and Windows forbids that while it loads this one
    g_origWndProc = reinterpret_cast<WNDPROC>(SetWindowLongPtrA(g_hwnd, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(&Hook_WndProc)));
    if (!g_headless) mod_common::sony_pads().listen(g_hwnd);
    apply_window();
    size_menu();
    ensure_presenter();
    PostMessageA(g_hwnd, WM_ACTIVATEAPP, TRUE, kFirstActivation);
    return g_hwnd;
}

// The place and the size of the window are the player's choice.
BOOL WINAPI Hook_MoveWindow(HWND hwnd, int x, int y, int w, int h, BOOL paint) { return hwnd == g_hwnd ? TRUE : MoveWindow(hwnd, x, y, w, h, paint); }
BOOL WINAPI Hook_SetWindowPos(HWND hwnd, HWND after, int x, int y, int w, int h, UINT flags) { return hwnd == g_hwnd ? TRUE : SetWindowPos(hwnd, after, x, y, w, h, flags); }
LONG WINAPI Hook_SetWindowLongA(HWND hwnd, int index, LONG v) { return hwnd == g_hwnd && (index == GWL_STYLE || index == GWL_EXSTYLE) ? GetWindowLongA(hwnd, index) : SetWindowLongA(hwnd, index, v); }
BOOL WINAPI Hook_ShowWindow(HWND hwnd, int cmd) { return hwnd == g_hwnd && cmd == SW_MINIMIZE ? TRUE : ShowWindow(hwnd, cmd); }
HWND WINAPI Hook_GetForegroundWindow() { return g_hwnd; }
BOOL WINAPI Hook_IsIconic(HWND hwnd) { return hwnd == g_hwnd ? FALSE : IsIconic(hwnd); }
BOOL WINAPI Hook_SystemParametersInfoA(UINT action, UINT n, PVOID data, UINT save) { return action == SPI_GETWORKAREA ? SystemParametersInfoA(action, n, data, save) : TRUE; } // nothing of Windows changes
BOOL WINAPI Hook_OpenClipboard(HWND hwnd) { return g_headless ? FALSE : OpenClipboard(hwnd); }

int WINAPI Hook_MessageBoxA(HWND owner, LPCSTR text, LPCSTR title, UINT type) {
    wchar_t w[1024] = {}, t[256] = {};
    MultiByteToWideChar(kGame.codePage, 0, text ? text : "", -1, w, static_cast<int>(std::size(w)) - 1);
    MultiByteToWideChar(kGame.codePage, 0, title ? title : "", -1, t, static_cast<int>(std::size(t)) - 1);
    RuntimeLogger::instance().logf("Message box: %s", wide_to_utf8(w).c_str());
    return g_headless ? (type & MB_TYPEMASK) == MB_YESNO ? IDNO : (type & MB_TYPEMASK) == MB_OK ? IDOK : IDCANCEL : MessageBoxW(owner, w, t, type);
}

// ---------------------------------------------------------------- other modules

HMODULE WINAPI Hook_LoadLibraryA(LPCSTR name) {
    const HMODULE m = LoadLibraryA(name);
    wchar_t path[MAX_PATH] = {};
    const std::wstring dir = g_dirW + L"\\";
    if (m && m != g_self && GetModuleFileNameW(m, path, MAX_PATH) && _wcsnicmp(path, dir.c_str(), dir.size()) == 0) hook_imports(m); // a part of the game
    return m;
}

BOOL WINAPI Hook_GetUserNameA(LPSTR out, LPDWORD size) {
    if (!g_headless) return GetUserNameA(out, size);
    if (!size || *size < 5) return FALSE;
    std::memcpy(out, "test", *size = 5);
    return TRUE;
}

// ---------------------------------------------------------------- registry

// The key of the game is a file beside it. Anything else is only read.
const HKEY kGameKey = reinterpret_cast<HKEY>(0x4D4F4448);

std::wstring options_path() { return g_dataDir + L"\\mod_options.ini"; }

LONG WINAPI Hook_RegCreateKeyExA(HKEY root, LPCSTR path, DWORD, LPSTR, DWORD, REGSAM, LPSECURITY_ATTRIBUTES, PHKEY out, LPDWORD what) {
    if (what) *what = REG_OPENED_EXISTING_KEY;
    if (!path || !kGame.registryKey || _stricmp(path, kGame.registryKey) != 0) return RegOpenKeyExA(root, path, 0, KEY_READ, out);
    *out = kGameKey;
    return ERROR_SUCCESS;
}

LONG WINAPI Hook_RegQueryValueExA(HKEY key, LPCSTR name, LPDWORD r, LPDWORD type, LPBYTE data, LPDWORD size) {
    if (key != kGameKey) return RegQueryValueExA(key, name, r, type, data, size);
    struct { DWORD type, size; BYTE bytes[504]; } v{};
    if (!name || !GetPrivateProfileStructW(L"options", utf8_to_wstring(name).c_str(), &v, sizeof(v), options_path().c_str())) return ERROR_FILE_NOT_FOUND;
    if (type) *type = v.type;
    const DWORD room = size ? *size : 0;
    if (size) *size = v.size;
    if (!data) return ERROR_SUCCESS;
    if (room < v.size) return ERROR_MORE_DATA;
    std::memcpy(data, v.bytes, v.size);
    return ERROR_SUCCESS;
}

LONG WINAPI Hook_RegSetValueExA(HKEY key, LPCSTR name, DWORD, DWORD type, const BYTE* data, DWORD size) {
    struct { DWORD type, size; BYTE bytes[504]; } v{type, size, {}};
    if (key != kGameKey || !name || size > sizeof(v.bytes)) return ERROR_ACCESS_DENIED;
    std::memcpy(v.bytes, data, size);
    return WritePrivateProfileStructW(L"options", utf8_to_wstring(name).c_str(), &v, sizeof(v), options_path().c_str()) ? ERROR_SUCCESS : ERROR_ACCESS_DENIED;
}

LONG WINAPI Hook_RegCloseKey(HKEY key) { return key == kGameKey ? ERROR_SUCCESS : RegCloseKey(key); }

// ---------------------------------------------------------------- clock and sound

// winmm.dll of Windows by its full path: in some games this DLL has to enter as the winmm.dll beside the game.
template <typename F> F winmm(const char* name) {
    static const HMODULE m = [] {
        wchar_t dir[MAX_PATH] = {};
        GetSystemDirectoryW(dir, MAX_PATH);
        return LoadLibraryW((std::wstring(dir) + L"\\winmm.dll").c_str());
    }();
    return reinterpret_cast<F>(reinterpret_cast<void*>(GetProcAddress(m, name)));
}

DWORD g_speed = 1; // tests: MOD_SPEED=n runs the game n times faster

DWORD WINAPI Hook_timeGetTime() {
    static const auto real = winmm<DWORD(WINAPI*)()>("timeGetTime");
    static std::mutex one;
    static GameClock clock{(winmm<MMRESULT(WINAPI*)(UINT)>("timeBeginPeriod")(1), real())};
    const DWORD times = g_speed * (hurrying() ? g_cfg.fastSpeed : 1);
    const std::lock_guard lock(one);
    return clock.at(real(), times);
}

// Tests: the MIDI synthesizer of Windows may play outside the sound session of the game, where scripts/mudo.py does not reach.
MMRESULT WINAPI Hook_midiStreamOpen(LPHMIDISTRM out, LPUINT device, DWORD n, DWORD_PTR callback, DWORD_PTR data, DWORD flags) {
    static const auto real = winmm<MMRESULT(WINAPI*)(LPHMIDISTRM, LPUINT, DWORD, DWORD_PTR, DWORD_PTR, DWORD)>("midiStreamOpen");
    if (g_headless) return MMSYSERR_NODRIVER;
    return real(out, device, n, callback, data, flags);
}

HRESULT WINAPI Hook_DirectSoundCreate(GUID* device, IDirectSound** out, IUnknown* outer) { return sound::create(device, out, outer, kGame.music); }

MMRESULT WINAPI Hook_auxSetVolume(UINT, DWORD) { return MMSYSERR_NOERROR; } // the volume of the CD drive, for all of Windows

HMMIO WINAPI Hook_mmioOpenA(LPSTR name, LPMMIOINFO info, DWORD flags) {
    static const auto real = winmm<HMMIO(WINAPI*)(LPSTR, LPMMIOINFO, DWORD)>("mmioOpenA");
    static const auto realW = winmm<HMMIO(WINAPI*)(LPWSTR, LPMMIOINFO, DWORD)>("mmioOpenW");
    if (!name) return real(name, info, flags);
    std::wstring path = disc::real_path(name);
    return realW(path.data(), info, flags);
}

// Videos and music tracks of the disc.
MCIERROR WINAPI Hook_mciSendCommandA(MCIDEVICEID id, UINT msg, DWORD_PTR flags, DWORD_PTR p) {
    static const auto real = winmm<MCIERROR(WINAPI*)(MCIDEVICEID, UINT, DWORD_PTR, DWORD_PTR)>("mciSendCommandA");
    static const auto realW = winmm<MCIERROR(WINAPI*)(MCIDEVICEID, UINT, DWORD_PTR, DWORD_PTR)>("mciSendCommandW"); // the folder may have letters of any language
    if (msg != MCI_OPEN || !(flags & MCI_OPEN_ELEMENT) || !p) return real(id, msg, flags, p);
    auto* open = reinterpret_cast<MCI_OPEN_PARMSA*>(p);
    const MCI_OPEN_PARMSA asked = *open;
    if (kGame.music) sound::watch_midi();
    const std::wstring file = disc::real_path(asked.lpstrElementName);
    std::wstring type, alias;
    const auto widen = [](LPCSTR& s, std::wstring& w) { w = utf8_to_wstring(s); s = reinterpret_cast<LPCSTR>(w.c_str()); };
    open->lpstrElementName = reinterpret_cast<LPCSTR>(file.c_str());
    if ((flags & (MCI_OPEN_TYPE | MCI_OPEN_TYPE_ID)) == MCI_OPEN_TYPE) widen(open->lpstrDeviceType, type);
    if (flags & MCI_OPEN_ALIAS) widen(open->lpstrAlias, alias);
    const MCIERROR r = realW(id, msg, flags, p);
    open->lpstrDeviceType = asked.lpstrDeviceType;
    open->lpstrElementName = asked.lpstrElementName;
    open->lpstrAlias = asked.lpstrAlias;
    RuntimeLogger::instance().logf("MCI: %s -> %lu", wide_to_utf8(file).c_str(), static_cast<unsigned long>(r));
    return r;
}

HRESULT WINAPI Hook_AVIFileOpenA(void** out, LPCSTR name, UINT mode, LPCLSID handler) {
    static const auto real = reinterpret_cast<HRESULT(WINAPI*)(void**, LPCWSTR, UINT, LPCLSID)>(reinterpret_cast<void*>(GetProcAddress(LoadLibraryW(L"avifil32.dll"), "AVIFileOpenW")));
    const std::wstring file = disc::real_path(name);
    const HRESULT r = real(out, file.c_str(), mode, handler);
    RuntimeLogger::instance().logf("AVI: %s -> 0x%08lX", wide_to_utf8(file).c_str(), static_cast<unsigned long>(r));
    return r;
}

HANDLE WINAPI Hook_CreateFileA(LPCSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES sa, DWORD how, DWORD flags, HANDLE model) {
    const HANDLE h = disc::OpenFile(path, access, share, sa, how, flags, model);
    if (g_headless && (access & GENERIC_WRITE)) RuntimeLogger::instance().logf("Writes: %s", wide_to_utf8(disc::real_path(path)).c_str()); // the tests check nothing goes outside the folder
    if (g_headless && h == INVALID_HANDLE_VALUE) RuntimeLogger::instance().logf("Not found: %s", wide_to_utf8(disc::real_path(path)).c_str());
    return h;
}

HRESULT WINAPI Hook_DirectDrawCreate(GUID*, void** out, IUnknown*) { return create_ddraw_proxy(get_ddraw_callbacks(), out); }

} // namespace

void hook_imports(HMODULE module) {
    const auto import = [module](const char* dll, const char* name, auto* hook) { patch_module_iat(module, dll, name, reinterpret_cast<void*>(hook), nullptr); };
#define MOD_HOOK(dll, name) import(dll, #name, &Hook_##name)
    MOD_HOOK("USER32.dll", CreateWindowExA);
    MOD_HOOK("USER32.dll", MoveWindow);
    MOD_HOOK("USER32.dll", SetWindowPos);
    MOD_HOOK("USER32.dll", SetWindowLongA);
    MOD_HOOK("USER32.dll", ShowWindow);
    MOD_HOOK("USER32.dll", GetForegroundWindow);
    MOD_HOOK("USER32.dll", IsIconic);
    MOD_HOOK("USER32.dll", GetSystemMetrics);
    MOD_HOOK("USER32.dll", GetClientRect);
    MOD_HOOK("GDI32.dll", GetDeviceCaps);
    MOD_HOOK("GDI32.dll", GetSystemPaletteEntries);
    MOD_HOOK("USER32.dll", GetWindowRect);
    MOD_HOOK("USER32.dll", ClientToScreen);
    MOD_HOOK("USER32.dll", ScreenToClient);
    MOD_HOOK("USER32.dll", GetCursorPos);
    MOD_HOOK("USER32.dll", SetCursorPos);
    MOD_HOOK("USER32.dll", GetAsyncKeyState);
    MOD_HOOK("USER32.dll", keybd_event);
    MOD_HOOK("USER32.dll", SystemParametersInfoA);
    MOD_HOOK("USER32.dll", OpenClipboard);
    MOD_HOOK("USER32.dll", MessageBoxA);
    MOD_HOOK("KERNEL32.dll", LoadLibraryA);
    MOD_HOOK("KERNEL32.dll", CreateFileA);
    import("KERNEL32.dll", "GetDriveTypeA", &disc::DriveType);
    import("KERNEL32.dll", "GetVolumeInformationA", &disc::VolumeInformation);
    import("KERNEL32.dll", "FindFirstFileA", &disc::FindFirst);
    import("KERNEL32.dll", "GetFileAttributesA", &disc::Attributes);
    MOD_HOOK("ADVAPI32.dll", RegCreateKeyExA);
    MOD_HOOK("ADVAPI32.dll", RegQueryValueExA);
    MOD_HOOK("ADVAPI32.dll", RegSetValueExA);
    MOD_HOOK("ADVAPI32.dll", RegCloseKey);
    MOD_HOOK("ADVAPI32.dll", GetUserNameA);
    MOD_HOOK("WINMM.dll", timeGetTime);
    MOD_HOOK("WINMM.dll", joyGetNumDevs);
    MOD_HOOK("WINMM.dll", joyGetPos);
    MOD_HOOK("WINMM.dll", joyGetPosEx);
    MOD_HOOK("WINMM.dll", joyGetDevCapsA);
    MOD_HOOK("WINMM.dll", midiStreamOpen);
    MOD_HOOK("WINMM.dll", auxSetVolume);
    MOD_HOOK("WINMM.dll", mmioOpenA);
    MOD_HOOK("WINMM.dll", mciSendCommandA);
    MOD_HOOK("AVIFIL32.dll", AVIFileOpenA);
    MOD_HOOK("DINPUT.dll", DirectInputCreateA);
    MOD_HOOK("DSOUND.dll", DirectSoundCreate);
    MOD_HOOK("DDRAW.dll", DirectDrawCreate);
#undef MOD_HOOK
}

// From the file: in memory Windows writes there the place where it put the program.
uint32_t image_base(const wchar_t* path) {
    std::ifstream f(std::filesystem::path(path), std::ios::binary);
    IMAGE_DOS_HEADER dos{};
    IMAGE_NT_HEADERS32 nt{};
    f.read(reinterpret_cast<char*>(&dos), sizeof(dos)).seekg(dos.e_lfanew).read(reinterpret_cast<char*>(&nt), sizeof(nt));
    return f && nt.OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR32_MAGIC ? nt.OptionalHeader.ImageBase : 0x400000;
}

void install_runtime_hooks(HMODULE selfDll) {
    g_self = selfDll;
    g_code = GetModuleHandleW(nullptr);
    wchar_t path[MAX_PATH] = {};
    GetModuleFileNameW(g_code, path, MAX_PATH);
    g_codeBase = image_base(path); // where the disassembler shows the program: addresses in the log and in code_patch.h are these
    g_dirW = path;
    g_dirW.resize(g_dirW.find_last_of(L'\\'));
    if (kGame.recognize && !kGame.recognize()) { // everything goes on to Windows
        open_log();
        tell(L"This is not a version of the game that the modernization knows, so it stays off and the game runs as it was made.\n\nInstall the modernization again over the original game.");
        return;
    }
    g_isHost = true;
    ensure_config();
    char speed[8] = {};
    if (g_headless && GetEnvironmentVariableA("MOD_SPEED", speed, sizeof(speed))) g_speed = static_cast<DWORD>(std::clamp(std::atoi(speed), 1, 16));
    if (kGame.install) kGame.install();
    g_can = {kGame.owners != nullptr, kGame.text != nullptr, kGame.history, kGame.may_hurry && kFastKey, kGame.save_folder != nullptr, kGame.smooth, kGame.music != nullptr};
    g_can.start = kGame.startOpensMenu;
    g_menu.set_features(g_can);
    hook_imports(g_code);
}

void said_by(const std::wstring& who) {
    const std::lock_guard lock(g_screen);
    g_menu.said_by(who);
}
void said(const std::wstring& text) {
    const std::lock_guard lock(g_screen);
    g_menu.said(text);
}

void closing() {
    g_gameQuitting = true;
    RuntimeLogger::instance().logf("Closing");
    for (int i = 0; i < 150 && g_writing; ++i) Sleep(10); // what is being written is written, for up to 1.5 s
}

bool autosave_on() { return g_cfg.autosave; }
bool smooth_motion() { return g_cfg.smooth; }
void skip_frame(bool skip) { g_skipFrame = skip; }

Quick quick_asked() {
    const std::lock_guard lock(g_screen);
    return GetTickCount64() - g_quickSince <= kQuickMs ? std::exchange(g_quick, Quick::None) : Quick::None; // too late: the player reads that it was not done
}

void autosave(const std::wstring& place, const void* state, size_t size) {
    if (!g_cfg.autosave) return;
    Autosave s;
    GetSystemTimeAsFileTime(&s.when);
    s.place = place;
    s.state.assign(static_cast<const uint8_t*>(state), static_cast<const uint8_t*>(state) + size);
    {
        const std::lock_guard lock(g_screen);
        if (!g_lastFrame.empty()) s.picture = small_picture(g_lastFrame.data());
    }
    ++g_writing;
    std::thread([s = std::move(s), folder = autosave_folder()] {
        static std::mutex one;
        const std::lock_guard lock(one);
        CreateDirectoryW(folder.c_str(), nullptr);
        const bool done = write_autosave(folder, s);
        --g_writing;
        RuntimeLogger::instance().logf("Automatic save: %s", done ? "done" : "failed");
        if (!done) show_notice(L"Automatic save failed");
    }).detach();
}

bool autosave_asked(void* state, size_t size) {
    const std::lock_guard lock(g_screen);
    if (g_chosen.state.size() != size) return false;
    std::memcpy(state, g_chosen.state.data(), size);
    return true;
}

std::wstring folder_of(const char* file) {
    wchar_t path[MAX_PATH] = {};
    MultiByteToWideChar(CP_ACP, 0, file, -1, path, MAX_PATH - 1);
    const std::wstring p = path;
    return p.substr(0, p.find_last_of(L'\\') + 1);
}

void show_notice(const wchar_t* text) {
    RuntimeLogger::instance().logf("Notice: %s", wide_to_utf8(text).c_str());
    const std::lock_guard lock(g_screen);
    if (!g_presenting || g_menu.is_open()) return;
    size_menu();
    g_notice = text;
    refresh_menu();
    start_timer(kNoticeTimer, 2000);
}

DirectDrawCallbacks get_ddraw_callbacks() {
    DirectDrawCallbacks cb;
    cb.onCooperativeHwnd = [](HWND) { ensure_presenter(); };
    cb.onPresentFrame = [](const uint32_t* bgra, int width, int height) {
        if (width != kW || height != kH) {
            if (static bool told = false; !std::exchange(told, true)) RuntimeLogger::instance().logf("Picture of %dx%d not shown: this base only knows %dx%d", width, height, kW, kH);
            return;
        }
        RuntimeLogger::instance().alive();
        g_gameThread = GetCurrentThreadId();
        if (kGame.messageKeys) poll_pad();               // a game that only reads messages asks for nothing
        if (std::exchange(g_skipFrame, false)) return;
        const std::lock_guard lock(g_screen);
        if (const bool fast = hurrying(); fast != g_fastShown || g_lookAsked) {
            g_fastShown = fast, g_lookAsked = false;
            if (!g_menu.is_open()) size_menu(), refresh_menu();
        }
        show_frame(bgra);
        if (static bool told = false; g_presenter.failures() >= 5 && !std::exchange(told, true)) // not a card that is only coming back
            tell(L"The picture of the game cannot be shown: Direct3D 11 does not open on this computer.\n\nUpdate the driver of the video card, and close the other programs that use it.");
        if (g_menuAsked) toggle_menu();
        if (g_photo != Photo::None) take_photo();
        if (g_shotAsked) save_shot();
    };
    return cb;
}

bool is_host_process() { return g_isHost; }

} // namespace mod
