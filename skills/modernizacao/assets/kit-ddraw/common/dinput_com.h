// DirectInput without DirectInput: the keyboard and the mouse come from the messages of the window, already through the
// controls the player chose. No device is taken from Windows, so nothing is read while another program is in front.
#pragma once

#include <windows.h>

#include <cstdint>

namespace mod {

struct MouseMove { long x, y; uint8_t buttons[4]; };  // DIMOUSESTATE without the wheel
struct InputSource {
    void (*keyboard)(uint8_t (&dik)[256]);             // 0x80: held
    void (*mouse)(MouseMove& out);                     // movement since the last call
};

HRESULT create_dinput(const InputSource& source, void** out);

} // namespace mod
