// What each game tells the shared code in host.cpp about itself. One kGame in runtime/<game>/src/game.cpp.
#pragma once

#include "hd_text.h"
#include "menu_theme.h"

#include <windows.h>

#include <cstdint>
#include <string>

namespace mod {

// A video, shown in the place of the 640x480 frame of the game: as large as the window allows, in its own shape. light: 0 is black.
struct Film { const uint32_t* bgra = nullptr; int w = 0, h = 0; float light = 1; };

struct Game {
    const char* windowClass = nullptr;   // of the window of the game. nullptr: the first large one
    bool windowsPointer = false;         // the game uses the pointer of Windows instead of drawing its own
    unsigned codePage = 0;               // of the texts of the game (932 Japanese, 936 and 950 Chinese, 949 Korean). 0: the one of Windows
    // The disc of the player as a folder (disc.h). Only plain checks of the label and the files: a game with an encrypted protection is not for this.
    const char* discLabel = nullptr;
    const char* discFile = nullptr;      // a file of the disc that is not in the installed game
    const char* registryKey = nullptr;       // under Software; nullptr: the game does not use the registry
    bool (*recognize)() = nullptr;           // the bytes of the known version are all there
    void (*install)() = nullptr;             // changes to its code
    // Who each point of the 640x480 frame being shown belongs to (Presenter::Owner), for the filters of the layers, and the scenery
    // with nothing over it. Only called while a filter is on. False: nothing is known for sure, so nothing is filtered.
    // Null: the menu does not offer the filters.
    bool (*owners)(uint8_t* owner, uint32_t* scenery) = nullptr;
    // Size and place of the large letters over the game's own; the face is the player's choice. The game tells hd_text.h each letter it
    // writes. Null: it does not, and the menu does not offer them.
    const hd::Look* text = nullptr;
    // The letters that belong to a picture of the game: takes them out of the frame and adds large ones. Called while the large letters are on.
    void (*labels)(uint32_t* frame, float scale, const hd::Look& look, std::vector<hd::Overlay>& out) = nullptr;
    // Whether the player only watches now, as in a battle or a talk: the key "speed" of actions.h then makes the clock of the game run faster.
    // Called often, and by any thread. Null: the menu does not offer it.
    bool (*may_hurry)() = nullptr;
    bool smooth = false;           // it asks smooth_motion() and moves that way: the menu then offers it
    // Of a DirectSound buffer the game makes (DSBCAPS_*, bytes): music, or an effect. Null: the menu does not offer the volumes.
    bool (*music)(DWORD flags, DWORD bytes) = nullptr;
    // Takes the windows and the pointer out of the 640x480 frame being shown, and tells what part of it is then worth a photo: the key
    // "photo_clean" of actions.h. False: it cannot now.
    bool (*without_interface)(uint32_t* bgra, RECT& part) = nullptr;
    // The look of the menu, asked for each time it opens. False: not now, and it stays as it was.
    bool (*theme)(MenuTheme& t) = nullptr;
    // The folder of the saves of the game, with a \ at the end: the automatic ones go to mod_autosave\ inside it, apart from the others. Null: the game has none, and the menu no page
    // for them.
    std::wstring (*save_folder)() = nullptr;
    // The keys the game learns from WM_KEYDOWN instead of asking for them (GetAsyncKeyState, DirectInput), as virtual keys: "\r\x1b" "S" is Enter, Esc
    // and S. Without this the gamepad and the keys the player chose do not reach it. Null: it asks for all of them. WM_CHAR is not made up.
    const char* messageKeys = nullptr;
    bool startOpensMenu = false;   // Start alone, besides Back + Start: in a game that has no action for it
    uint16_t secondMenuKey = 0;    // opens the menu too, besides Home: VK_F1 in a game that has no use for it
    bool history = false;          // it calls said_by() and said(): the menu then has the page with what was said
    bool (*film)(Film& f) = nullptr; // asked for each frame, in the thread of the game. False: none is playing
};
extern const Game kGame;

// What the people of the game say, for the page "Dialogue" of the menu. said_by starts a speech (empty: nobody in particular), said goes on.
void said_by(const std::wstring& who);
void said(const std::wstring& text);

// Quick save and quick load. The game calls quick_asked() wherever both are safe: the answer is what the player has just asked for, once. Asked anywhere else, the player reads that it cannot be done now.
// Auto: one of the automatic saves, chosen in the menu; autosave_asked() has it.
enum class Quick { None, Save, Load, Auto };
Quick quick_asked();

// Automatic save. The game calls autosave() where a quick save is safe, when the player has just come to another map, with the same bytes.
// The file is written by another thread.
void autosave(const std::wstring& place, const void* state, size_t size);
bool autosave_asked(void* state, size_t size); // false: it has another size
bool autosave_on();                    // the player wants them: ask it before making the bytes for autosave()
bool smooth_motion();
void skip_frame(bool skip);            // the next one is not shown: another comes right after it
void closing();                        // the game has begun to end: these fail when they free their things, and the player does not have to know
std::wstring folder_of(const char* file); // in the letters of Windows, as the games write it. With a \ at the end
void show_notice(const wchar_t* text); // a short line over the picture, for a moment

void hook_imports(HMODULE module); // the functions of Windows this DLL answers instead, in one more module of the game

} // namespace mod
