// Example: the test game (jogo.cpp) with its text, menu colors and keys. To try it, copy it over modelo/src/game.cpp.
// Ilha: a 640x480, 16-bit DirectDraw game, 25 turns a second. Arrows by GetAsyncKeyState; Enter, S and Esc by WM_KEYDOWN; text by GDI TextOutA.
#include "code_patch.h"
#include "host.h"
#include "iat_hook.h"

#include <windows.h>

namespace mod {
namespace {

const hd::Look kLook{};

decltype(&TextOutA) g_textOut = TextOutA;

// Each letter of the game is told to hd_text.h, which draws it again in the resolution of the screen.
BOOL WINAPI text_out(HDC dc, int x, int y, LPCSTR text, int n) {
    DIBSECTION dib{};
    if (GetObjectW(GetCurrentObject(dc, OBJ_BITMAP), sizeof(dib), &dib) != sizeof(dib) || dib.dsBm.bmWidth != 640 || dib.dsBm.bmHeight != 480)
        return g_textOut(dc, x, y, text, n);
    const hd::Picture p{static_cast<const uint8_t*>(dib.dsBm.bmBits), dib.dsBm.bmWidthBytes, dib.dsBm.bmBitsPixel / 8};
    hd::begin(hd::Align::Flow, {}, -1); // each word ends 1 point before the game's own, so the space stays
    BOOL done = TRUE;
    for (int i = 0; i < n; ++i) {
        SIZE s{};
        GetTextExtentPoint32A(dc, text + i, 1, &s);
        // Spaces are not told: hd_text.h joins the words of a font of uneven widths when it gets them, and each word then starts where the game put it.
        if (text[i] == ' ') { done &= g_textOut(dc, x, y, text + i, 1); x += s.cx; continue; }
        wchar_t letter = 0;
        MultiByteToWideChar(CP_ACP, 0, text + i, 1, &letter, 1);
        GdiFlush();
        hd::before(p, x, y, s.cx, s.cy);
        done &= g_textOut(dc, x, y, text + i, 1);
        GdiFlush();
        hd::after(p, letter);
        x += s.cx;
    }
    hd::end();
    return done;
}

bool theme(MenuTheme& t) { // the greens of the ground, the cream of the face and the red of the shirt of the game
    t.back = RGB(20, 54, 32);
    t.rowBack = RGB(29, 74, 42);
    t.rowChosenBack = RGB(49, 122, 58);
    t.field = RGB(15, 42, 25);
    t.fieldLine = RGB(70, 120, 76);
    t.line = RGB(65, 150, 75);
    t.lineChosen = t.title = t.textChosen = t.bar = RGB(255, 206, 156);
    t.text = t.value = t.tabChosen = RGB(248, 244, 230);
    t.dim = t.tab = RGB(170, 200, 170);
    t.buttonChosenBack = t.waiting = RGB(168, 52, 49);
    t.font = L"Georgia";
    return true;
}

} // namespace

const Game kGame = {
    .windowClass = "IlhaDeTeste",
    // .recognize: the bytes depend on the compiler of each one; a real game has them
    .install = [] { patch_module_iat(g_code, "GDI32.dll", "TextOutA", reinterpret_cast<void*>(&text_out), reinterpret_cast<void**>(&g_textOut)); },
    .text = &kLook,
    .theme = theme,
    .messageKeys = "\rS\x1b",
    .startOpensMenu = true,
    .secondMenuKey = VK_F1,   // the game reads only the arrows, Enter, S and Esc
};

} // namespace mod
