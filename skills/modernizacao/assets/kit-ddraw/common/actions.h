#pragma once

#include "input_mapper.h"
#include "title.h" // of each game

#include <iterator>

namespace mod {

using mod_common::InputBindings;
using mod_common::PadButton;

constexpr bool kLeftStickPoints = false; // the left stick walks, the right one moves the pointer

// The keys the game asks for (third column) and the button of each. Change this list to what the game really uses: a line taken out is not in the menu.
// Look at what each key does before giving it a button: where Esc closes the game at once, B is not the place for it.
constexpr mod_common::ActionDef kActions[] = {
    {"up", "Up", VK_UP, {{VK_UP, 0}, {PadButton::DPadUp, PadButton::LStickUp}}},
    {"down", "Down", VK_DOWN, {{VK_DOWN, 0}, {PadButton::DPadDown, PadButton::LStickDown}}},
    {"left", "Left", VK_LEFT, {{VK_LEFT, 0}, {PadButton::DPadLeft, PadButton::LStickLeft}}},
    {"right", "Right", VK_RIGHT, {{VK_RIGHT, 0}, {PadButton::DPadRight, PadButton::LStickRight}}},
    {"ok", "OK / Talk", VK_RETURN, {{VK_RETURN, 0}, {PadButton::A, PadButton::None}}},
    {"ok2", "OK (second key)", VK_SPACE, {{VK_SPACE, 0}, {PadButton::None, PadButton::None}}},
    {"cancel", "Cancel / Menu", VK_ESCAPE, {{VK_ESCAPE, 0}, {PadButton::B, PadButton::None}}},
    {"lclick", "Click / Walk", VK_LBUTTON, {{VK_LBUTTON, 0}, {PadButton::RT, PadButton::None}}},
    {"rclick", "Right click / Cancel", VK_RBUTTON, {{VK_RBUTTON, 0}, {PadButton::LT, PadButton::None}}},
    {"speed", "Fast forward", VK_TAB, {{VK_TAB, 0}, {PadButton::RB, PadButton::None}}},
    {"photo", "Photo", VK_F12, {{VK_F12, 0}, {PadButton::None, PadButton::None}}},
    {"photo_clean", "Photo without the interface", VK_F8, {{VK_F8, 0}, {PadButton::None, PadButton::None}}},
    {"quick_save", "Quick save", VK_F5, {{VK_F5, 0}, {PadButton::None, PadButton::None}}}, // answered by this DLL: check that the game has no use for the last five
    {"quick_load", "Quick load", VK_F9, {{VK_F9, 0}, {PadButton::None, PadButton::None}}},
};
constexpr int kActionCount = static_cast<int>(std::size(kActions));
static_assert(kActionCount <= static_cast<int>(mod_common::kMaxControlActions));

inline InputBindings default_controls() { return mod_common::make_default_input_bindings(kActions, kActionCount); }

} // namespace mod
