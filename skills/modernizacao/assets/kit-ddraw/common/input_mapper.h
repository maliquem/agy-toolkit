#pragma once

#include <windows.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <ostream>
#include <string>

namespace mod_common {

enum class PadButton : uint8_t {
    None = 0,
    DPadUp,
    DPadDown,
    DPadLeft,
    DPadRight,
    LStickUp,
    LStickDown,
    LStickLeft,
    LStickRight,
    A,
    B,
    X,
    Y,
    LB,
    RB,
    LT,
    RT,
    Back,
    Start,
    LThumb,
    RThumb,
    RStickUp,
    RStickDown,
    RStickLeft,
    RStickRight,
    Count,
};

struct XInputGamepadData {
    uint16_t wButtons = 0;
    uint8_t bLeftTrigger = 0;
    uint8_t bRightTrigger = 0;
    int16_t sThumbLX = 0;
    int16_t sThumbLY = 0;
    int16_t sThumbRX = 0;
    int16_t sThumbRY = 0;
};

struct XInputStateData {
    uint32_t dwPacketNumber = 0;
    XInputGamepadData gamepad{};
};

static_assert(sizeof(XInputGamepadData) == 12, "XINPUT_GAMEPAD ABI mismatch");
static_assert(sizeof(XInputStateData) == 16, "XINPUT_STATE ABI mismatch");

using FnXInputGetState = DWORD(WINAPI*)(DWORD dwUserIndex, XInputStateData* pState);

struct ActionBinding {
    uint16_t keys[2] = {0, 0};
    PadButton pads[2] = {PadButton::None, PadButton::None};
};

struct ActionDef {
    const char* id = "";
    const char* label = "";
    uint16_t origVk = 0;
    ActionBinding defaults{};
};

static constexpr size_t kMaxControlActions = 24;

struct InputBindings {
    std::array<ActionBinding, kMaxControlActions> slots{};
    size_t count = 0;
};

enum class PadNavEvent : uint8_t {
    None = 0,
    Up,
    Down,
    Left,
    Right,
    Confirm,
    Cancel,
    PrevTab,
    NextTab,
    Clear,
};

struct XInputPollOutput {
    bool connected = false;
    bool sony = false;          // names of the buttons
    int activeSlot = -1;        // 0 to 3 XInput, 4 to 7 DualShock 4 and DualSense
    bool toggleMenuChord = false;
    std::array<bool, static_cast<size_t>(PadButton::Count)> down{};
    std::array<bool, static_cast<size_t>(PadButton::Count)> pressed{};
    float cursorDx = 0.0f;
    float cursorDy = 0.0f;
    std::array<PadNavEvent, 8> navEvents{};
    size_t navCount = 0;
    PadButton firstCaptureButton = PadButton::None;
};

InputBindings make_default_input_bindings(const ActionDef* defs, size_t defCount);

uint16_t normalize_bind_vk(uint16_t vk);
inline uint16_t g_secondMenuKey = 0; // the one of Game in host.h; Home opens the menu in all games
bool is_reserved_system_key(uint16_t vk);

const char* key_token_name(uint16_t vk, char* scratchBuf, size_t scratchLen);
std::string format_key_name(uint16_t vk);
uint16_t parse_key_token(const std::string& token);

const char* pad_button_name(PadButton btn);
PadButton parse_pad_button_token(const std::string& token);

bool set_action_key_slot(InputBindings& bindings, size_t actionIdx, int slot, uint16_t vk);
bool set_action_pad_slot(InputBindings& bindings, size_t actionIdx, int slot, PadButton btn);
bool clear_action_slot(InputBindings& bindings, size_t actionIdx, int col);

bool parse_controls_ini_kv(
    InputBindings& bindings,
    const ActionDef* defs,
    size_t defCount,
    const std::string& keyLower,
    const std::string& value);
void write_controls_ini_section(
    std::ostream& os,
    const InputBindings& bindings,
    const ActionDef* defs,
    size_t defCount);

void apply_radial_deadzone(int16_t rawX, int16_t rawY, int16_t deadzone, float& outX, float& outY);

class XInputGamepad {
public:
    static constexpr uint8_t kTriggerPressThreshold = 120u;
    static constexpr uint8_t kTriggerReleaseThreshold = 80u;
    static constexpr uint64_t kDisconnectBackoffMs = 2000u;
    static constexpr float kCursorMaxSpeedPxPerSec = 920.0f;

    XInputGamepad() = default;
    // FreeLibrary is intentionally omitted to avoid Win32 Loader Lock / DLL teardown hazards inside ddraw.dll.
    ~XInputGamepad();
    XInputGamepad(const XInputGamepad&) = delete;
    XInputGamepad& operator=(const XInputGamepad&) = delete;
    XInputGamepad(XInputGamepad&&) = delete;
    XInputGamepad& operator=(XInputGamepad&&) = delete;

    // Optional test injection bypassing LoadLibraryW. Passing nullptr restores lazy OS DLL loading.
    void set_get_state_fn_for_tests(FnXInputGetState fn);

    // The stick that moves the pointer: right by default.
    void set_pointer_stick(bool left) { m_leftPoints = left; }
    // Dead zone of both sticks (part of their way) and speed of the pointer (1 = normal).
    void set_stick(float deadzone, float speed) { m_deadzone = deadzone; m_speed = speed; }
    XInputPollOutput poll(uint64_t nowMs, float dtSec, bool menuOpen);


    void reset_state();

private:
    bool ensure_loaded();

    bool m_loadAttempted = false;
    // Kept loaded for process lifetime once XInputGetState resolves (see ~XInputGamepad).
    HMODULE m_xinputDll = nullptr;
    FnXInputGetState m_getState = nullptr;
    FnXInputGetState m_testGetState = nullptr;

    bool m_connected = false;
    bool m_leftPoints = false;
    float m_deadzone = 0.24f, m_speed = 1;
    int m_activeSlot = -1;
    std::array<uint64_t, 4> m_nextProbeMs{};
    std::array<bool, static_cast<size_t>(PadButton::Count)> m_prevDown{};
    bool m_prevLt = false;
    bool m_prevRt = false;
    bool m_prevChord = false;
    bool m_chordSuppressActive = false;
    std::array<bool, static_cast<size_t>(PadButton::Count)> m_withheld{}; // pressed while the menu was open: not for the game until let go

    float m_cursorAccumX = 0.0f;
    float m_cursorAccumY = 0.0f;

    uint64_t m_navRepeatMs = 0;
    PadNavEvent m_navRepeatDir = PadNavEvent::None;
};

} // namespace mod_common
