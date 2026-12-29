// The look of the settings menu. A game fills what it has, with pictures read from its own installed files, and hands it
// to Menu::set_theme(). Whatever is left as it is here keeps the plain look; a picture that is missing or wrong falls back
// to the color of the same place.
#pragma once

#include <windows.h>

#include <cstdint>
#include <vector>

namespace mod {

struct ThemePicture {
    int w = 0, h = 0;
    std::vector<uint32_t> bgra;          // rows from the top, 0xAARRGGBB, not multiplied by the transparency
    explicit operator bool() const { return w > 0 && h > 0 && bgra.size() == static_cast<size_t>(w) * h; }
};

// A frame in nine parts: the corners keep their shape, the sides and the middle grow with the box.
struct ThemeFrame {
    ThemePicture picture;
    int left = 0, top = 0, right = 0, bottom = 0; // size of the corners, in points of the picture
    bool tile = false;                   // sides and middle: repeated (patterns) instead of stretched (plain or shaded)
    explicit operator bool() const { return picture && left >= 0 && top >= 0 && right >= 0 && bottom >= 0 && left + right < picture.w && top + bottom < picture.h; }
};

struct MenuTheme {
    int lines = 480;                     // height of the game's picture: its menus and this one get the same size on the screen

    ThemeFrame card;                     // frame and background of the whole menu
    ThemeFrame row, rowChosen;           // a line of the menu
    ThemeFrame button, buttonChosen;     // page tabs, close, arrows
    ThemePicture cursor;                 // at the left of the chosen line
    int cursorX = 0;                     // moves it to the right, in points of the game
    ThemePicture close;                  // in place of the X that closes the menu
    ThemePicture pointer;                // of the mouse, its tip at the first point; see Menu::pointer()
    bool titleCentered = false;

    // CLR_INVALID in a color of a surface or line: not drawn, the card shows.
    COLORREF back = RGB(17, 19, 27), rowBack = RGB(25, 28, 40), rowChosenBack = RGB(54, 50, 48);
    COLORREF buttonBack = CLR_INVALID, buttonChosenBack = RGB(92, 70, 34);
    COLORREF field = RGB(17, 19, 27), fieldLine = RGB(62, 58, 52), waiting = RGB(130, 92, 28); // where a key goes; while waiting for it
    COLORREF line = RGB(120, 98, 58), lineChosen = RGB(230, 190, 110);
    COLORREF title = RGB(230, 190, 110), text = RGB(232, 228, 216), textChosen = RGB(230, 190, 110), value = RGB(232, 228, 216), dim = RGB(158, 160, 170);
    COLORREF tab = RGB(158, 160, 170), tabChosen = RGB(255, 236, 190), notice = RGB(255, 196, 120), good = RGB(130, 220, 160);
    COLORREF bar = RGB(230, 190, 110);   // filled part of a slider
    COLORREF shadow = CLR_INVALID;       // behind every letter

    const wchar_t* font = L"Segoe UI";   // must exist in every Windows, or be loaded by the game before
    int weight = FW_SEMIBOLD, titleWeight = FW_BOLD, smallWeight = FW_NORMAL;
    float letter = 1;                    // size of the letters, for fonts that look small or large

    RECT inset{};                        // room for a thick frame around the contents, in points of a window 720 high
};

} // namespace mod
