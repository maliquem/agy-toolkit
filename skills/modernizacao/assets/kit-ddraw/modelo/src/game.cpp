// Everything specific to this game. It starts almost empty and already gives: window and borderless, any resolution, the menu (Home), picture
// filters, old TV, color, HDR, gamepad, key remapping, photo. What stays nullptr is not offered in the menu. Fill one at a time, each with its proof.
#include "code_patch.h"
#include "host.h"

#include <windows.h>

namespace mod {

const Game kGame = {
    // .windowClass = "...",            // from the log (mod_runtime.log), if the first large window is not the one of the game
    // .windowsPointer = true,          // if the pointer disappears over the game
    // .codePage = 950,                 // of the message boxes
    // .registryKey = "SOFTWARE\\...",  // then mod_options.ini answers in place of the registry
    // The bytes at the places that will be changed, so that another version of the game is left alone:
    // .recognize = [] { return has_bytes(0x401000, {0x55, 0x8B, 0xEC}); },
    // .install = [] { patch_call(0x401234, 0x405000, my_function); },   // the call at 0x401234, which goes to 0x405000 today. False: nothing was changed
    // .messageKeys = "\r\x1b",         // the keys it reads from WM_KEYDOWN: without them the gamepad does nothing there
    .secondMenuKey = 0,                 // VK_F1 only after seeing that the game has no use for F1
};

} // namespace mod
