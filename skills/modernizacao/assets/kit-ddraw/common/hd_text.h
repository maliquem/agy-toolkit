#pragma once

#include <windows.h>

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

// Text in the resolution of the screen, over a picture of 640x480. The game still draws each letter in its own surface, so whatever it
// does with the text keeps working. This remembers the points each letter changed. When the picture is about to be shown, the letters
// that are still there leave it, what was under them comes back, and the same letters are drawn large at the same place.
// Everything here is for the thread of the game.
namespace mod::hd {

struct Sprite {
    int w = 0, h = 0;
    std::vector<uint32_t> bgra;         // straight alpha
    std::shared_ptr<void> texture;      // made and kept by the presenter
    unsigned device = 0;
};

struct Overlay {
    std::shared_ptr<Sprite> sprite;
    int x = 0, y = 0;                   // in points of the window, from the corner of the picture
    uint32_t color = 0xFFFFFFFF;        // times the one of the sprite
};

// ---------------------------------------------------------------- where the letters go

struct Look {
    std::wstring face = L"Palatino Linotype";
    float em = 17, baseline = 13.5f;    // size of the letters, and where they stand from the top of the game's own; in points of the game, for letters of 16
    bool operator==(const Look&) const = default;
};
void set_look(const Look& look);

enum class Align {
    Flow,                               // sentences: each letter right after the one before it
    Columns,                            // lists: words start at the column of the game, numbers keep every digit in its own
    Center,                             // the same, with each group of words in the middle of its own columns
};

struct Spot { float x = 0, squeeze = 1; }; // squeeze: width of the letter, times its natural one
struct Pen { float x = 0, squeeze = 1; bool on = false; }; // where the last letter of a sentence ended; on: the next one goes on from there

// The letters of one line. cells: the left of the column of each one, and the end of the last. What is too wide for the columns of its own
// words, and the spaces after them, gets narrower letters. ahead: what the game will still write in this line. right: how far the last word
// of a sentence may go, when there is room after its columns; a list stays in them, as the box around the chosen line does. Below 0: how much
// before their end, in both.
std::vector<Spot> place(const std::wstring& line, const std::vector<int>& cells, Align align, const std::function<float(wchar_t)>& width, Pen& pen, const std::wstring& ahead = {}, float right = 0);

// ---------------------------------------------------------------- what the game writes

struct Picture { const uint8_t* at; int pitch, bytes; }; // where it writes: 640x480 points of 1 or 2 bytes
struct Ramp { uint16_t top, bottom; };                  // letters that go from one color to another, with a black shadow one point down and right

// begin, then before and after for each letter (spaces too), then end. The letters of a text that is not on the picture, or that the font does
// not have, are not to be told: they stay as the game draws them. step: how far the next letter is, when its place starts inside this one.
// whole: it is not a part of the sentence that comes letter by letter, which goes on after it as if it were not there.
// None of these takes a lock: they are for the thread of the game that draws. If another thread may show the picture (WM_PAINT), it has to wait for
// a lock that the game holds while it writes.
void begin(Align align, const std::wstring& ahead = {}, float right = 0, bool whole = false);
void before(const Picture& p, int x, int y, int w, int h, int step = 0);
void after(const Picture& p, wchar_t letter, const Ramp* ramp = nullptr);
void forget(int x, int y, int w, int h);                // the game wrote there something that stays as it is
void end();
bool has_letter(wchar_t c);

// A few words that the game keeps as a picture, or a number of a picture font. em: times the one of the Look. base: from the top of its place to the
// line the letters stand on. ink: of the edge. The colors of the letters come from the ones the game draws.
struct Title {
    std::wstring text;
    float em = 1, base = 12;
    enum class Edge { Shadow, Outline, Glow } edge = Edge::Shadow;
    uint32_t ink = 0;
    bool italic = false, bold = false, streak = false;   // streak: a light that comes in at one side of the place and goes out at the other
    bool snug = false;                                   // no wider than the letters of the game: a box may go around them, inside the place
};
// from, to: before and after the game draws it.
void title(const Picture& from, const Picture& to, const RECT& place, const Title& t);

// The next picture shown is made by the game out of others, a step of a change of screen: the text is looked for in those. In place, it is `from`
// with part/256 of `to`, when there is one, and then shade (-255 to 255) more light. at: where the corner of the screen would be.
void change(const Picture& from, const Picture& to, const RECT& place, int part, int shade);

// now: the points about to be shown; frame: the same in colors, which loses the small letters that go in the list as large ones.
// hidden: 1 for each point where something is over the text. scale: points of the window for each one of the game.
std::vector<Overlay> compose(const Picture& now, uint32_t* frame, float scale, const std::function<uint32_t(uint16_t)>& color, std::vector<uint8_t>& hidden);

} // namespace mod::hd
