// DualShock 4 and DualSense, by cable or Bluetooth, read as an XInput gamepad. Windows sends their reports to the game's
// window (raw input): nothing to install, and plugging in or out arrives as a message.
#pragma once

#include "input_mapper.h"

#include <windows.h>

#include <algorithm>
#include <cstdint>
#include <mutex>
#include <vector>

namespace mod_common {

enum class SonyModel { None, DualShock4, DualSense };

inline SonyModel sony_model(DWORD vendor, DWORD product) {
    if (vendor != 0x054C) return SonyModel::None;
    if (product == 0x05C4 || product == 0x09CC || product == 0x0BA0) return SonyModel::DualShock4;
    return product == 0x0CE6 || product == 0x0DF2 ? SonyModel::DualSense : SonyModel::None; // and DualSense Edge
}

// Over Bluetooth both start with the short report of the DualShock 4 (0x01), until some program asks for the full one.
inline bool read_sony_report(SonyModel model, const uint8_t* r, size_t n, XInputGamepadData& out) {
    const bool full = model == SonyModel::DualSense && ((r[0] == 0x01 && n == 64) || r[0] == 0x31);
    const size_t at = r[0] == 0x01 ? 1 : r[0] == 0x31 && full ? 2 : r[0] == 0x11 && model == SonyModel::DualShock4 ? 3 : 0;
    if (!at || n < at + 10) return false;
    const uint8_t *stick = r + at, *button = r + at + (full ? 7 : 4), *trigger = r + at + (full ? 4 : 7);
    const auto axis = [](uint8_t v) { return static_cast<int16_t>(v * 257 - 32768); };
    static constexpr uint16_t kHat[16] = {1, 1 | 8, 8, 8 | 2, 2, 2 | 4, 4, 4 | 1}; // clockwise from up; 8 = released
    out = {};
    out.wButtons = kHat[button[0] & 15];
    static constexpr struct { int byte; uint8_t bit; uint16_t x; } kButtons[] = {
        {0, 0x10, 0x4000}, {0, 0x20, 0x1000}, {0, 0x40, 0x2000}, {0, 0x80, 0x8000},  // square X, cross A, circle B, triangle Y
        {1, 0x01, 0x0100}, {1, 0x02, 0x0200}, {1, 0x10, 0x0020}, {1, 0x20, 0x0010}, {1, 0x40, 0x0040}, {1, 0x80, 0x0080},
    };
    for (const auto& b : kButtons) if (button[b.byte] & b.bit) out.wButtons |= b.x;
    out.bLeftTrigger = trigger[0];
    out.bRightTrigger = trigger[1];
    out.sThumbLX = axis(stick[0]);
    out.sThumbLY = static_cast<int16_t>(-1 - axis(stick[1]));
    out.sThumbRX = axis(stick[2]);
    out.sThumbRY = static_cast<int16_t>(-1 - axis(stick[3]));
    return true;
}

// The window tells it what arrives; the game asks for the states, maybe in another thread.
class SonyPads {
    struct Pad { HANDLE device; SonyModel model; XInputGamepadData state; };
    std::vector<Pad> pads;
    std::mutex mutex;

public:
    std::vector<XInputGamepadData> states() {
        const std::lock_guard lock(mutex);
        std::vector<XInputGamepadData> out;
        for (const Pad& p : pads) out.push_back(p.state);
        return out;
    }

    void listen(HWND hwnd) {
        const RAWINPUTDEVICE want{1, 5, RIDEV_DEVNOTIFY, hwnd}; // gamepads; the ones already connected are announced too
        RegisterRawInputDevices(&want, 1, sizeof(want));
    }

    void release() { // without focus no report comes
        const std::lock_guard lock(mutex);
        for (Pad& p : pads) p.state = {};
    }

    void on_message(UINT msg, WPARAM wp, LPARAM lp) {
        const std::lock_guard lock(mutex);
        if (msg == WM_INPUT_DEVICE_CHANGE) {
            const auto device = reinterpret_cast<HANDLE>(lp);
            std::erase_if(pads, [&](const Pad& p) { return p.device == device; });
            RID_DEVICE_INFO info{};
            UINT size = info.cbSize = sizeof(info);
            if (wp != GIDC_ARRIVAL || GetRawInputDeviceInfoW(device, RIDI_DEVICEINFO, &info, &size) == static_cast<UINT>(-1) || info.dwType != RIM_TYPEHID) return;
            if (const SonyModel m = sony_model(info.hid.dwVendorId, info.hid.dwProductId); m != SonyModel::None && pads.size() < 4) pads.push_back({device, m, {}});
        } else if (msg == WM_INPUT) {
            UINT size = 0;
            GetRawInputData(reinterpret_cast<HRAWINPUT>(lp), RID_INPUT, nullptr, &size, sizeof(RAWINPUTHEADER));
            std::vector<uint8_t> data(size);
            if (!size || GetRawInputData(reinterpret_cast<HRAWINPUT>(lp), RID_INPUT, data.data(), &size, sizeof(RAWINPUTHEADER)) != data.size()) return;
            const auto& raw = *reinterpret_cast<const RAWINPUT*>(data.data());
            if (raw.header.dwType != RIM_TYPEHID || !raw.data.hid.dwCount || !raw.data.hid.dwSizeHid) return;
            for (Pad& p : pads) {
                if (p.device == raw.header.hDevice) read_sony_report(p.model, raw.data.hid.bRawData + (raw.data.hid.dwCount - 1) * raw.data.hid.dwSizeHid, raw.data.hid.dwSizeHid, p.state);
            }
        }
    }
};

inline SonyPads& sony_pads() {
    static auto* all = new SonyPads;
    return *all;
}

} // namespace mod_common
