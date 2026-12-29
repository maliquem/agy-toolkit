#include "hd_text.h"

#include <usp10.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cwctype>
#include <iterator>
#include <list>
#include <map>
#include <optional>
#include <ranges>
#include <tuple>

namespace mod::hd {
namespace {

constexpr int kW = 640, kH = 480, kMost = 24, kWidest = 160; // the largest letter and the largest title, in points
constexpr float kUsual = 16;                            // the letters a Look is for; others are larger or smaller in proportion
constexpr int kRef = 1000;                              // widths are measured at this size: the same proportions at any resolution
constexpr float kMargin = 3;                            // the last word of a line may always go this much past its columns
constexpr wchar_t kDash = 0x2013, kJoined = 0x3000;     // kJoined: a space that the large text leaves out
constexpr int kSteps = 32;                              // of the squeeze
constexpr size_t kMaxLetters = 3000, kMaxSprites = 1500;

struct Letter {
    int x, y, w, h, step;
    wchar_t code;
    unsigned line;                                      // the letters of one line of a text
    Align align;
    float right;
    Spot spot;                                          // of a title: where its room starts, and its width
    std::vector<uint16_t> before, after;
    int ink;                                            // points it changed
    uint16_t color;                                     // of them
    Ramp ramp;                                          // both 0: they have one color
    bool shadow;                                        // some of it shows
    mutable bool seen;                                  // in the last picture
    std::shared_ptr<const Title> title;                 // instead of a letter
};
// Never freed, like the presenter: the sprites hold textures.
std::list<Letter>& g_letters = *new std::list<Letter>;
struct Drawn { std::shared_ptr<Sprite> sprite; int left, top; unsigned used; };
using Kind = std::tuple<wchar_t, int, int, uint32_t, uint32_t>;
std::map<Kind, Drawn>& g_sprites = *new std::map<Kind, Drawn>;
using TitleKind = std::tuple<std::wstring, int, int, int, int, uint32_t, uint32_t, uint32_t>;
std::map<TitleKind, Drawn>& g_titles = *new std::map<TitleKind, Drawn>;
unsigned g_frame = 0, g_lines = 0;

Look g_look;
Align g_align = Align::Columns;
std::wstring g_ahead;
float g_right = 0;
bool g_whole = false;
std::vector<Letter> g_text;                             // between begin and end
struct { std::vector<uint16_t> pictures[2]; RECT place; int part, shade; bool on; } g_change;
Pen g_pen;                                              // of the sentence that comes in parts
unsigned g_line = 0;                                    // the one it writes
int g_penX = 0, g_penY = 0;                             // the column after the last letter of the sentence

HDC memory_dc() {
    static const HDC dc = CreateCompatibleDC(nullptr);
    return dc;
}

// squeeze in kSteps; kSteps: the natural width.
HFONT gdi_font(int px, int squeeze, bool italic = false, bool bold = false) {
    static std::map<std::tuple<std::wstring, int, int, bool, bool>, HFONT> made;
    HFONT& h = made[{g_look.face, px, squeeze, italic, bold}];
    if (h) return h;
    const auto make = [&](int width) { return CreateFontW(-px, width, 0, 0, bold ? FW_BOLD : FW_NORMAL, italic, 0, 0, DEFAULT_CHARSET, OUT_TT_PRECIS, CLIP_DEFAULT_PRECIS, ANTIALIASED_QUALITY, DEFAULT_PITCH, g_look.face.c_str()); };
    h = make(0);
    if (squeeze == kSteps) return h;
    TEXTMETRICW m{};
    const HGDIOBJ old = SelectObject(memory_dc(), h);
    GetTextMetricsW(memory_dc(), &m);
    SelectObject(memory_dc(), old);
    DeleteObject(h);
    return h = make(std::max(1L, std::lround(static_cast<float>(m.tmAveCharWidth) * squeeze / kSteps)));
}

// In the font now in memory_dc(). Digits all of the same height, when the font has them: in Constantia and Sitka the usual ones go up and down.
WORD glyph_of(wchar_t c) {
    WORD glyph = 0, even = 0;
    GetGlyphIndicesW(memory_dc(), &c, 1, &glyph, 0);
    if (c < L'0' || c > L'9') return glyph;
    constexpr auto tag = [](const char (&s)[5]) { return static_cast<OPENTYPE_TAG>(s[0] | s[1] << 8 | s[2] << 16 | s[3] << 24); };
    SCRIPT_CACHE cache = nullptr;
    const bool found = SUCCEEDED(ScriptSubstituteSingleGlyph(memory_dc(), &cache, nullptr, tag("latn"), 0, tag("lnum"), 1, glyph, &even)) && even;
    ScriptFreeCache(&cache);
    return found ? even : glyph;
}

float width(wchar_t c) {
    if (c == kJoined) return 0;
    static std::map<wchar_t, float> known;
    static std::wstring face;
    if (face != g_look.face) known.clear(), face = g_look.face;
    const auto [it, fresh] = known.try_emplace(c, 0.0f);
    if (fresh) {
        INT w = 0;
        const HGDIOBJ old = SelectObject(memory_dc(), gdi_font(kRef, kSteps));
        WORD glyph = glyph_of(c);
        GetCharWidthI(memory_dc(), 0, 1, &glyph, &w);
        SelectObject(memory_dc(), old);
        it->second = static_cast<float>(w) / kRef;
    }
    return it->second * g_look.em;
}

// How much of each point the letters cover, in the font now in memory_dc().
std::vector<uint8_t> covered(int w, int h, int x, int y, const std::wstring& glyphs) {
    static const auto weight = [] {                      // light letters over a dark ground look thinner than they are
        std::array<uint8_t, 256> made{};
        for (int i = 0; i < 256; ++i) made[i] = static_cast<uint8_t>(std::lround(255 * std::pow(i / 255.0f, 0.75f)));
        return made;
    }();
    std::vector<uint8_t> out(static_cast<size_t>(w) * h);
    BITMAPINFO bi{};
    bi.bmiHeader = {sizeof(BITMAPINFOHEADER), w, -h, 1, 32, BI_RGB, 0, 0, 0, 0, 0};
    void* bits = nullptr;
    const HDC dc = memory_dc();
    if (const HBITMAP bmp = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0)) {
        const HGDIOBJ old = SelectObject(dc, bmp);
        SetBkMode(dc, TRANSPARENT);
        SetTextAlign(dc, TA_BASELINE | TA_LEFT);
        SetTextColor(dc, RGB(255, 255, 255));
        ExtTextOutW(dc, x, y, ETO_GLYPH_INDEX, nullptr, glyphs.data(), static_cast<UINT>(glyphs.size()), nullptr);
        GdiFlush();
        for (size_t i = 0; i < out.size(); ++i) out[i] = weight[static_cast<const uint32_t*>(bits)[i] & 255];
        SelectObject(dc, old);
        DeleteObject(bmp);
    }
    return out;
}

uint32_t between(uint32_t top, uint32_t bottom, float part) { // part: 0 to 1
    const int down = static_cast<int>(std::lround(std::clamp(part, 0.0f, 1.0f) * 256));
    uint32_t color = 0;
    for (int shift = 0; shift < 24; shift += 8) color |= ((top >> shift & 255) * (256 - down) + (bottom >> shift & 255) * down) / 256 << shift;
    return color;
}

// top, bottom: its colors, white when only the overlay has one.
const Drawn& sprite_of(wchar_t c, int px, int squeeze, uint32_t top = 0xFFFFFFFF, uint32_t bottom = 0xFFFFFFFF) {
    Drawn& d = g_sprites[{c, px, squeeze, top, bottom}];
    d.used = g_frame;
    if (d.sprite) return d;
    const int side = px / 3 + 1, up = px + px / 8;
    auto s = std::make_shared<Sprite>();
    s->w = px + px / 4 + 2 * side;
    s->h = up + px / 3 + 1;
    s->bgra.resize(static_cast<size_t>(s->w) * s->h);
    const HGDIOBJ old = SelectObject(memory_dc(), gdi_font(px, squeeze));
    const auto ink = covered(s->w, s->h, side, up, {static_cast<wchar_t>(glyph_of(c))});
    SelectObject(memory_dc(), old);
    const float first = up - g_look.baseline / g_look.em * px, tall = kUsual / g_look.em * px; // the place of the small letter
    for (int y = 0; y < s->h; ++y) {
        const uint32_t color = between(top, bottom, (y - first) / tall);
        for (int x = 0; x < s->w; ++x) s->bgra[y * s->w + x] = static_cast<uint32_t>(ink[y * s->w + x]) << 24 | color;
    }
    d = {std::move(s), side, up, g_frame};
    return d;
}

// The mean of the points at most r away, twice.
std::vector<float> softened(const std::vector<uint8_t>& from, int w, int h, int r) {
    std::vector<float> a(from.begin(), from.end()), b(a.size());
    const auto run = [r](const std::vector<float>& in, std::vector<float>& out, int lines, int n, int line, int next) {
        for (int l = 0; l < lines; ++l) {
            float sum = 0;
            for (int i = -r; i < n; ++i) {
                if (i + r < n) sum += in[l * line + (i + r) * next];
                if (i - r > 0) sum -= in[l * line + (i - r - 1) * next];
                if (i >= 0) out[l * line + i * next] = sum / (2 * r + 1);
            }
        }
    };
    for (int again = 0; again < 2; ++again) run(a, b, h, w, w, 1), run(b, a, w, h, 1, w);
    return a;
}

// No wider than its room, w.
const Drawn& sprite_of(const Title& t, float w, float scale, uint32_t top, uint32_t bottom) {
    const int px = std::max(1, static_cast<int>(std::lround(g_look.em * t.em * scale))), room = static_cast<int>(w * scale), reach = static_cast<int>(std::ceil(3 * scale));
    Drawn& d = g_titles[{t.text, px, room, static_cast<int>(t.edge), t.italic | t.bold << 1, t.ink, top, bottom}];
    d.used = g_frame;
    if (d.sprite) return d;
    const HDC dc = memory_dc();
    std::wstring glyphs;
    SIZE size{};
    const auto measure = [&](int squeeze) {
        SelectObject(dc, gdi_font(px, squeeze, t.italic, t.bold));
        glyphs.clear();
        for (const wchar_t c : t.text) glyphs += static_cast<wchar_t>(glyph_of(c));
        GetTextExtentPointI(dc, reinterpret_cast<WORD*>(glyphs.data()), static_cast<int>(glyphs.size()), &size);
    };
    const HGDIOBJ old = GetCurrentObject(dc, OBJ_FONT);
    measure(kSteps);
    for (int squeeze = kSteps; size.cx > room && squeeze > kSteps / 2;) measure(--squeeze); // the widths of a font go in steps
    auto s = std::make_shared<Sprite>();
    const int up = px + reach, wide = std::max<int>(room, size.cx);
    s->w = wide + 2 * reach;
    s->h = up + px / 3 + reach;
    const auto ink = covered(s->w, s->h, reach + (wide - static_cast<int>(size.cx)) / 2, up, glyphs);
    SelectObject(dc, old);
    const bool shadow = t.edge == Title::Edge::Shadow, outline = t.edge == Title::Edge::Outline;
    const int off = std::max(1, static_cast<int>(std::lround(scale)));
    const auto soft = shadow ? std::vector<float>{} : softened(ink, s->w, s->h, std::max(1, static_cast<int>(std::lround(scale * (outline ? 0.5f : 1.0f)))));
    for (int y = 0; y < s->h; ++y) for (int x = 0; x < s->w; ++x) {
        const int i = y * s->w + x;
        const float edge = shadow ? (y >= off && x >= off ? ink[i - off * s->w - off] : 0) : std::min(255.0f, soft[i] * (outline ? 4.0f : 1.8f));
        const float over = ink[i], all = over + edge * (255 - over) / 255; // the letter goes over its edge
        s->bgra.push_back(static_cast<uint32_t>(std::lround(all)) << 24 | between(t.ink, between(top, bottom, (y - up + px * 0.7f) / (px * 0.7f)), all > 0 ? over / all : 1));
    }
    d = {std::move(s), reach + (wide - room) / 2, up, g_frame};
    return d;
}

void copy(const Picture& p, const Letter& l, std::vector<uint16_t>& to) {
    to.resize(static_cast<size_t>(l.w) * l.h);
    uint16_t* out = to.data();
    for (int y = 0; y < l.h; ++y) for (int x = 0; x < l.w; ++x) {
        const uint8_t* const from = p.at + (l.y + y) * p.pitch + (l.x + x) * p.bytes;
        *out++ = p.bytes == 1 ? *from : *reinterpret_cast<const uint16_t*>(from);
    }
}

// Gives the letters of one line their places.
void place_line(const std::vector<Letter*>& letters, Pen& pen, const std::wstring& ahead, float right) {
    std::wstring line;
    std::vector<int> cells;
    for (const Letter* l : letters) line += l->code, cells.push_back(l->x);
    cells.push_back(letters.back()->x + letters.back()->step);
    const float size = letters[0]->h / kUsual;
    const std::vector<Spot> spots = place(line, cells, letters[0]->align, [size](wchar_t c) { return width(c) * size; }, pen, ahead, right);
    for (size_t i = 0; i < letters.size(); ++i) letters[i]->spot = spots[i];
}

// The same letter written again and again at one place, over a ground that changes: a few are enough, for the pictures the game keeps.
void keep(Letter& l) {
    int kept = 0;
    for (auto old = g_letters.rbegin(); old != g_letters.rend() && kept < 4; ++old) {
        if (old->x != l.x || old->y != l.y || old->code != l.code || (l.title && old->title->text != l.title->text)) continue;
        const bool equal = l.after == old->after && l.before == old->before;
        if (equal || ++kept == 4) { g_letters.erase(std::next(old).base()); break; }
    }
    g_letters.push_back(std::move(l));
    while (g_letters.size() > kMaxLetters) {             // what is written once and stays, as the names of the group, is not the first to go
        const auto old = std::ranges::find(g_letters, false, &Letter::seen);
        g_letters.erase(old == g_letters.end() ? g_letters.begin() : old);
    }
}

} // namespace

void set_look(const Look& look) {
    if (look == g_look) return;
    if (look.face != g_look.face) g_sprites.clear(), g_titles.clear();
    g_look = look;
    std::map<unsigned, std::vector<Letter*>> lines;     // what is already written gets its new places
    for (Letter& l : g_letters) if (!l.title) lines[l.line].push_back(&l);
    for (auto& [number, letters] : lines) {
        Pen pen;
        place_line(letters, pen, L"", letters[0]->right);
        if (number == g_line) g_pen = pen;
    }
}

std::vector<Spot> place(const std::wstring& line, const std::vector<int>& cells, Align align, const std::function<float(wchar_t)>& width, Pen& pen, const std::wstring& ahead, float right) {
    const int n = static_cast<int>(line.size());
    std::vector<Spot> out(n);
    std::wstring all = line + ahead;
    const int most = static_cast<int>(all.size());
    const auto cell = [&](int i) { return static_cast<float>(i <= n ? cells[i] : cells[n] + (i - n) * (n ? cells[n] - cells[n - 1] : 8)); };
    const auto space = [&](int i) { return i >= most || all[i] == L' '; };
    const auto wide = [&](int i) { return cell(i + 1) - cell(i); };
    for (int i = 1, from = 0; i < n; ++i) {              // wide letters with spaces between them are one word, O N
        if (space(i)) continue;
        if (i - from > 1 && wide(from) > wide(i - 1) && wide(i) > wide(i - 1)) std::fill(all.begin() + from + 1, all.begin() + i, kJoined);
        from = i;
    }
    const auto word_end = [&](int i) { while (!space(i)) ++i; return i; };
    const auto number = [&](int i) { return align != Align::Flow && std::none_of(all.begin() + i, all.begin() + word_end(i), [](wchar_t c) { return std::iswalpha(c); }); };
    // Words with as many spaces before as after were put in the middle of a window.
    const int head = static_cast<int>(line.find_first_not_of(L' ')), tail = n - 1 - static_cast<int>(line.find_last_not_of(L' '));
    if (align == Align::Columns && head > 0 && std::abs(head - tail) <= 1 && line.find(L"  ", head) >= static_cast<size_t>(n - tail)) align = Align::Center;
    for (int i = 0; i < n;) {
        if (space(i)) {
            out[i].x = cell(i);
            if (pen.on) pen.x += width(L' ') * pen.squeeze;
            if (space(i + 1) && i + 1 < most) pen.on = false; // a gap: what comes next is in a column of its own
            ++i;
            continue;
        }
        if (number(i)) {
            for (const int e = std::min(n, word_end(i)); i < e; ++i) {
                const float room = cell(i + 1) - cell(i), w = width(all[i]);
                out[i] = {cell(i) + std::max(0.0f, room - w) / 2, std::min(1.0f, room / w)};
            }
            pen.on = false;
            continue;
        }
        int e = word_end(i);
        while (e + 1 < most && !space(e + 1) && !number(e + 1) && (align == Align::Flow || wide(e + 1) == wide(e - 1))) e = word_end(e + 1);
        if (!pen.on) {
            float w = 0;
            for (int k = i; k < e; ++k) w += width(all[k]);
            const float own = cell(e) - cell(i);
            int next = e;
            while (next < most && all[next] == L' ') ++next;
            const float room = (next < most ? cell(next) - width(L' ') : right < 0 ? cell(next) + right : std::max(cell(next) + kMargin, align == Align::Flow ? right : 0)) - cell(i);
            pen = {cell(i), std::min(1.0f, room / w), true};
            if (align == Align::Center) pen.x += (own - w * pen.squeeze) / 2;
        }
        for (; i < std::min(n, e); ++i) {
            out[i] = {pen.x, pen.squeeze};
            pen.x += width(all[i]) * pen.squeeze;
        }
        if (align != Align::Flow && i < n) pen.on = false;
    }
    return out;
}

bool has_letter(wchar_t c) {
    static std::map<std::pair<std::wstring, wchar_t>, bool> known;
    const auto [it, fresh] = known.try_emplace({g_look.face, c}, true);
    if (fresh) {
        WORD glyph = 0;
        const HGDIOBJ old = SelectObject(memory_dc(), gdi_font(kRef, kSteps));
        it->second = GetGlyphIndicesW(memory_dc(), &c, 1, &glyph, GGI_MARK_NONEXISTING_GLYPHS) != GDI_ERROR && glyph != 0xFFFF;
        SelectObject(memory_dc(), old);
    }
    return it->second;
}

void begin(Align align, const std::wstring& ahead, float right, bool whole) {
    g_align = align;
    g_right = right;
    g_ahead = ahead;
    g_whole = whole;
    g_text.clear();
}

void before(const Picture& p, int x, int y, int w, int h, int step) {
    g_text.push_back({x, y, w, h, step ? step : w, 0, 0, g_align, g_right, {}, {}, {}, 0, 0, {}, false, false, nullptr});
    if (x < 0 || y < 0 || w > kMost || h > kMost || x + w > kW || y + h > kH) { g_text.pop_back(); return; }
    copy(p, g_text.back(), g_text.back().before);
}

void after(const Picture& p, wchar_t letter, const Ramp* ramp) {
    if (g_text.empty() || g_text.back().code) return;
    Letter& l = g_text.back();
    l.code = letter;
    copy(p, l, l.after);
    for (int i = 0; i < l.w * l.h; ++i) if (l.after[i] != l.before[i]) ++l.ink, l.color = l.after[i];
    if (ramp) l.ramp = *ramp, l.color = ramp->top, l.shadow = std::ranges::any_of(std::views::iota(0, l.w * l.h), [&](int i) { return l.after[i] == 0 && l.before[i]; });
}

void forget(int x, int y, int w, int h) {
    g_letters.remove_if([&](const Letter& l) { return l.x < x + w && x < l.x + l.w && l.y < y + h && y < l.y + l.h; });
}

void end() {
    Pen own;
    unsigned ownLine = 0;
    Pen& pen = g_whole ? own : g_pen;
    unsigned& number = g_whole ? ownLine : g_line;
    for (size_t i = 0; i < g_text.size();) {
        std::vector<Letter*> line{&g_text[i]};
        while (++i < g_text.size() && g_text[i].y == line[0]->y && g_text[i].x == line.back()->x + line.back()->step) line.push_back(&g_text[i]);
        if (g_whole || g_align != Align::Flow || line[0]->x != g_penX || line[0]->y != g_penY) pen = {}, number = ++g_lines;
        for (Letter* l : line) l->line = number;
        // Lines of dashes stand for something missing: longer ones, that nearly touch as in the game.
        if (g_align != Align::Flow) for (size_t k = 1; k < line.size(); ++k) if (line[k]->code == L'-' && (line[k - 1]->code == L'-' || line[k - 1]->code == kDash)) line[k - 1]->code = line[k]->code = kDash;
        place_line(line, pen, i == g_text.size() ? g_ahead : L"", g_right);
        if (g_whole) continue;
        g_penX = line.back()->x + line.back()->step;
        g_penY = line[0]->y;
    }
    for (Letter& l : g_text) keep(l);
    g_text.clear();
}

void title(const Picture& from, const Picture& to, const RECT& place, const Title& t) {
    const int w = place.right - place.left, h = place.bottom - place.top;
    if (place.left < 0 || place.top < 0 || place.right > kW || place.bottom > kH || w > kWidest || h > kWidest) return;
    Letter l{place.left, place.top, w, h, w, L'\xE000', ++g_lines, Align::Center, 0, {}, {}, {}, 0, 0, {}, false, false, std::make_shared<Title>(t)};
    copy(from, l, l.before);
    copy(to, l, l.after);
    if (t.streak && l.x > 0 && l.x + w < kW) for (int y = 0; y < h; ++y) {
        const auto light = [&](int x, int shift, int most) {
            const auto part = [&](const Picture& p) { return *reinterpret_cast<const uint16_t*>(p.at + (l.y + y) * p.pitch + x * 2) >> shift & most; };
            return part(to) - part(from);
        };
        for (const auto [shift, most] : {std::pair{11, 31}, {5, 63}, {0, 31}}) {
            const int first = light(l.x - 1, shift, most), last = light(l.x + w, shift, most);
            for (int x = 0; x < w; ++x) {
                uint16_t& p = l.before[y * w + x];
                p = static_cast<uint16_t>((p & ~(most << shift)) | std::clamp((p >> shift & most) + (first * (w - x) + last * x) / w, 0, most) << shift);
            }
        }
    }
    for (int i = 0; i < w * h; ++i) l.ink += l.after[i] != l.before[i];
    int left = w, end = -1;                              // of the letters, without the edge
    // The mean of the lighter points of some lines; the others are of the edge.
    const auto lighter = [&](float first, float last) {
        const auto light = [](uint16_t p) { return (p >> 11) * 2 + (p >> 5 & 63) + (p & 31) * 2; };
        int most = 0, sum[3] = {}, count = 0;
        const auto each = [&](auto use) {
            for (int i = 0; i < w * h; ++i) if (const float down = (i / w - t.base) / (g_look.em * t.em); down >= first && down < last && l.after[i] != l.before[i]) use(l.after[i], i % w);
        };
        each([&](uint16_t p, int) { most = std::max(most, light(p)); });
        each([&](uint16_t p, int x) { if (light(p) * 5 >= most * 3) sum[0] += p >> 11, sum[1] += p >> 5 & 63, sum[2] += p & 31, ++count, left = std::min(left, x), end = std::max(end, x); });
        return static_cast<uint16_t>(count ? sum[0] / count << 11 | sum[1] / count << 5 | sum[2] / count : 0);
    };
    l.ramp = {lighter(-1, -0.4f), lighter(-0.3f, 0)};    // the letters go from -0.7 to 0
    l.spot = {static_cast<float>(l.x), static_cast<float>(w)};
    if (t.snug && left <= end) l.spot = {static_cast<float>(l.x + left - 1), static_cast<float>(end - left + 3)};
    if (l.ink) keep(l);
}

namespace {

void read(const Picture& p, const RECT& place, std::vector<uint16_t>& points) {
    points.resize(kW * kH);
    for (int y = place.top; y < place.bottom; ++y) for (int x = place.left; x < place.right; ++x) {
        const uint8_t* const from = p.at + y * p.pitch + x * p.bytes;
        points[y * kW + x] = p.bytes == 1 ? *from : *reinterpret_cast<const uint16_t*>(from);
    }
}

// The ground with the light that turned the letter into p, as the one around the box of a chosen word; nothing if it is something else.
std::optional<uint16_t> lit(uint16_t ground, uint16_t letter, uint16_t p, float strongest = 0.6f) {
    float most = 0, part = 0;
    int out = 0;
    const auto each = [&](auto use) { for (const auto [shift, white] : {std::pair{11, 31}, {5, 63}, {0, 31}}) use(shift, white, letter >> shift & white, p >> shift & white); };
    each([&](int, int white, int from, int to) { if (const float dark = 1 - static_cast<float>(from) / white; dark > most) most = dark, part = static_cast<float>(to - from) / (white - from); });
    if (part < 0 || part > strongest) return {};
    each([&](int shift, int white, int from, int to) {
        const int g = ground >> shift & white;
        if (std::abs(from + (white - from) * part - to) > white / 10.0f) out = -1;
        if (out >= 0) out |= static_cast<int>(std::lround(g + (white - g) * part)) << shift;
    });
    return out < 0 ? std::nullopt : std::optional{static_cast<uint16_t>(out)};
}

// Takes the letters of points out of it and of frame.
std::vector<Overlay> take_letters(std::vector<uint16_t>& points, uint32_t* frame, float scale, const std::function<uint32_t(uint16_t)>& color, std::vector<uint8_t>& hidden, int shade = 0) {
    std::vector<Overlay> out;
    // A letter is there while most of it is. Under it the ground may move, as figures of the map do behind a window half seen through; then all
    // of the letter is there, and stands out. One that is under something is there too, if others of its line are.
    std::vector<const Letter*> there, under;
    std::vector<unsigned> lines, touched;                // with a letter that is there; with one that something covers in part
    static std::vector<uint8_t> taken;
    taken.assign(kW * kH, 0);
    const auto place_of = [](const Letter& l, int i) { return (l.y + i / l.w) * kW + l.x + i % l.w; };
    struct Match { int same = 0, left = 0, back = 0, over = 0, alike = 0; };
    const auto match = [&](const Letter& l) {
        Match m;
        for (int i = 0; i < l.w * l.h; ++i) {
            const uint16_t p = points[place_of(l, i)];
            const bool ink = l.after[i] != l.before[i];
            m.same += p == l.after[i];
            m.left += ink && p == l.after[i];
            m.back += ink && p == l.before[i];
            m.alike += !ink && l.ink && p == l.color;
            m.over += i % l.w < l.step && taken[place_of(l, i)];
        }
        return m;
    };
    const auto stands = [](const Letter& l, const Match& m) {
        const int all = l.w * l.h;
        return (m.left * 2 >= l.ink && m.same * 2 >= all) || (l.ink && m.left == l.ink && !m.over && m.alike * 4 <= all - l.ink);
    };
    std::map<unsigned, std::pair<int, int>> inks;        // of each line, what stands and all: a dot of an old text may match the picture by chance
    for (auto it = g_letters.rbegin(); it != g_letters.rend(); ++it) { // where a new letter is, the old one only looks like it
        auto& [standing, all] = inks[it->line];
        all += it->ink;
        const Match m = match(*it);
        if (m.over * 2 > it->step * it->h || !stands(*it, m)) continue; // the line below may reach over its foot
        standing += it->ink;
        for (int i = 0; i < it->w * it->h; ++i) taken[place_of(*it, i)] = 1;
    }
    std::ranges::fill(taken, 0);
    for (auto it = g_letters.rbegin(); it != g_letters.rend(); ++it) { // the last one written is on top
        const Letter& l = *it;
        const int all = l.w * l.h;
        const Match m = match(l);
        const bool whole = m.left == l.ink;
        const auto& [standing, line] = inks[l.line];
        l.seen = standing * 8 >= line && stands(l, m);
        if (l.seen) {
            there.push_back(&l);
            if (l.ink) (whole ? lines : touched).push_back(l.line);
            // Where the ground moved, a point under the letter becomes like the nearest one beside it.
            const auto ground = [&](int i) {
                if (m.same == all) return l.before[i];
                for (int reach = 1; reach < 4; ++reach) for (const auto& [dx, dy] : {std::pair{-reach, 0}, std::pair{reach, 0}, std::pair{0, -reach}, std::pair{0, reach}}) {
                    const int x = i % l.w + dx, y = i / l.w + dy, n = y * l.w + x;
                    if (x < 0 || y < 0 || x >= l.w || y >= l.h || l.after[n] != l.before[n]) continue;
                    const uint16_t p = points[place_of(l, n)];
                    return p == l.after[n] || (l.title && lit(p, l.after[n], p, 1)) ? l.before[i] : p; // the box is not the ground
                }
                return l.before[i];
            };
            std::vector<uint16_t> under_it(all);
            for (int i = 0; i < all; ++i) under_it[i] = l.after[i] != l.before[i] ? ground(i) : 0;
            for (int i = 0; i < all; ++i) {
                const int at = place_of(l, i);
                taken[at] = 1;
                if (points[at] != l.after[i]) {
                    if (whole) continue;
                    if (const auto p = l.title ? lit(l.before[i], l.after[i], points[at]) : std::nullopt) points[at] = *p, frame[at] = color(*p);
                    else hidden[at] = 1;
                }
                else if (l.after[i] != l.before[i]) points[at] = under_it[i], frame[at] = color(under_it[i]);
            }
        } else if (!m.over && (!l.ink || m.back * 2 < l.ink)) under.push_back(&l);
    }
    lines.insert(lines.end(), touched.begin(), touched.end());
    std::sort(lines.begin(), lines.end());
    std::sort(touched.begin(), touched.end());
    for (const Letter* l : there) {                      // a space: only beside a covered letter is it known that something is over it
        if (l->ink || !std::binary_search(touched.begin(), touched.end(), l->line)) continue;
        for (int i = 0; i < l->w * l->h; ++i) if (points[place_of(*l, i)] != l->after[i]) hidden[place_of(*l, i)] = 1;
    }
    for (const Letter* l : under) {
        if (!std::binary_search(lines.begin(), lines.end(), l->line)) continue;
        // A space alone may only have the ground moving under it, and the letter beside it may reach into its place.
        if (!l->ink && !std::binary_search(touched.begin(), touched.end(), l->line) && !std::ranges::any_of(under, [&](const Letter* o) { return o->ink && o->line == l->line; })) continue;
        there.push_back(l);
        // What still shows of it, beside or above the thing that covers it: whole columns and rows.
        const int all = l->w * l->h;
        bool rows[kWidest], columns[kWidest], seen = false;
        std::fill_n(rows, kWidest, true);
        std::fill_n(columns, kWidest, true);
        const auto clear = [&](int i) { return rows[i / l->w] || columns[i % l->w]; };
        for (int i = 0; i < all; ++i) if (points[place_of(*l, i)] != l->after[i]) rows[i / l->w] = columns[i % l->w] = false;
        for (int i = 0; i < all; ++i) seen |= clear(i) && l->after[i] != l->before[i];
        for (int i = 0; i < all; ++i) {
            const int at = place_of(*l, i);
            taken[at] = 1;
            if (!seen || !clear(i)) hidden[at] = 1;
            else if (l->after[i] != l->before[i]) points[at] = l->before[i], frame[at] = color(l->before[i]);
        }
    }
    // The large letter may reach out of the place of the small one: what covers its edge goes on there.
    for (const Letter* l : there) for (int y = l->y; y < l->y + l->h; ++y) for (const auto& [edge, step] : {std::pair{l->x, -1}, std::pair{l->x + l->w - 1, 1}}) {
        if (!hidden[y * kW + edge]) continue;
        for (int x = edge + step; x >= 0 && x < kW && std::abs(x - edge) <= l->w; x += step) if (!taken[y * kW + x]) hidden[y * kW + x] = 1;
    }
    std::vector<Overlay> shadows;                        // under all the letters: one never darkens the letter before it
    for (const Letter* l : there) {
        if (!l->ink) continue;
        const float size = l->title ? 1 : l->h / kUsual;
        const int px = std::max(1, static_cast<int>(std::lround(g_look.em * size * scale))), squeeze = std::clamp(static_cast<int>(std::floor(l->spot.squeeze * kSteps + 0.01f)), kSteps / 4, kSteps);
        const bool ramp = l->ramp.top || l->ramp.bottom;
        const auto put = [&](std::vector<Overlay>& to, const Drawn& d, float off, uint32_t ink) {
            if (shade > 0 && PtInRect(&g_change.place, {l->x, l->y})) ink = (ink & 0xFFFFFF) | static_cast<uint32_t>(255 - shade) << 24;
            if (shade < 0 && PtInRect(&g_change.place, {l->x, l->y})) for (int shift = 0; shift < 24; shift += 8) {
                const int own = ramp ? static_cast<int>((color(l->ramp.top) >> shift & 255) + (color(l->ramp.bottom) >> shift & 255)) / 2 : 255, c = static_cast<int>(ink >> shift & 255);
                ink = (ink & ~(255u << shift)) | static_cast<uint32_t>(own ? std::max(0, ramp ? c * (own + shade) / own : c + shade) : 0) << shift;
            }
            to.push_back({d.sprite, static_cast<int>(std::lround((l->spot.x + off) * scale)) - d.left, static_cast<int>(std::lround((l->y + g_look.baseline * size + off) * scale)) - d.top, ink});
        };
        if (l->title) {
            put(out, sprite_of(*l->title, l->spot.squeeze, scale, color(l->ramp.top), color(l->ramp.bottom)), 0, 0xFFFFFFFF);
            out.back().x = static_cast<int>(std::lround(l->spot.x * scale)) - (out.back().sprite->w - static_cast<int>(l->spot.squeeze * scale)) / 2;
            out.back().y += static_cast<int>(std::lround((l->title->base - g_look.baseline) * scale));
            continue;
        }
        if (l->shadow) put(shadows, sprite_of(l->code, px, squeeze), 1, 0xFF000000);
        put(out, ramp ? sprite_of(l->code, px, squeeze, color(l->ramp.top), color(l->ramp.bottom)) : sprite_of(l->code, px, squeeze), 0, ramp ? 0xFFFFFFFF : color(l->color));
    }
    out.insert(out.begin(), shadows.begin(), shadows.end());
    if (g_sprites.size() > kMaxSprites) std::erase_if(g_sprites, [](const auto& s) { return s.second.used != g_frame; });
    if (g_titles.size() > kMaxSprites) std::erase_if(g_titles, [](const auto& s) { return s.second.used != g_frame; });
    return out;
}

} // namespace

void change(const Picture& from, const Picture& to, const RECT& place, int part, int shade) {
    g_change.place = place;
    g_change.part = part;
    g_change.shade = shade;
    g_change.on = true;
    read(from, place, g_change.pictures[0]);
    g_change.pictures[1].clear();
    if (to.at) read(to, place, g_change.pictures[1]);
}

std::vector<Overlay> compose(const Picture& now, uint32_t* frame, float scale, const std::function<uint32_t(uint16_t)>& color, std::vector<uint8_t>& hidden) {
    hidden.assign(kW * kH, 0);
    const bool changing = std::exchange(g_change.on, false);
    if (g_letters.empty()) return {};
    ++g_frame;
    static std::vector<uint16_t> points;
    read(now, {0, 0, kW, kH}, points);
    if (!changing) return take_letters(points, frame, scale, color, hidden);

    struct Side { std::vector<uint16_t> points; std::vector<uint32_t> plain, frame; std::vector<uint8_t> hidden; std::vector<Overlay> text; };
    static Side sides[2];
    const auto& [pictures, place, part, shade, on] = g_change;
    const int count = pictures[1].empty() ? 1 : 2;
    const auto in_place = [&](auto use) { for (int y = place.top; y < place.bottom; ++y) for (int x = place.left; x < place.right; ++x) use(y * kW + x); };
    for (int i = 0; i < count; ++i) {
        Side& s = sides[i];
        s.points = points;
        s.frame.assign(frame, frame + kW * kH);
        in_place([&](int p) { s.points[p] = pictures[i][p], s.frame[p] = color(pictures[i][p]); });
        s.plain = s.frame;
        s.hidden.assign(kW * kH, 0);
        s.text = take_letters(s.points, s.frame.data(), scale, color, s.hidden, shade);
        for (int p = 0; p < kW * kH; ++p) hidden[p] |= s.hidden[p];
    }
    const Side& from = sides[0], & to = sides[count - 1];
    const auto mixed = [&](uint32_t a, uint32_t b, int shift) { return std::clamp((static_cast<int>(a >> shift & 255) * (256 - part) + static_cast<int>(b >> shift & 255) * part) / 256 + shade, 0, 255); };
    std::vector<uint32_t> shown(frame, frame + kW * kH);
    std::copy(from.frame.begin(), from.frame.end(), frame);
    in_place([&](int p) {
        frame[p] = shown[p];
        if (from.frame[p] == from.plain[p] && to.frame[p] == to.plain[p]) return;
        uint32_t c = shown[p] & 0xFF000000;
        bool other = false;                              // something the game drew over the change, as the pointer
        for (int shift = 0; shift < 24; shift += 8) {
            other |= std::abs(mixed(from.plain[p], to.plain[p], shift) - static_cast<int>(shown[p] >> shift & 255)) > 24; // colors of 5 bits, cut at each step
            c |= static_cast<uint32_t>(mixed(from.frame[p], to.frame[p], shift)) << shift;
        }
        if (other) hidden[p] = 1; else frame[p] = c;
    });
    std::vector<Overlay> out = from.text;
    if (count == 1) return out;
    const auto same = [](const Overlay& a, const Overlay& b) { return a.sprite == b.sprite && a.x == b.x && a.y == b.y && a.color == b.color; };
    const auto fade = [](Overlay& o, int much) { o.color = (o.color & 0xFFFFFF) | static_cast<uint32_t>(255 * much / 256) << 24; };
    for (Overlay& o : out) if (std::ranges::none_of(to.text, [&](const Overlay& b) { return same(o, b); })) fade(o, 256 - part);
    for (Overlay o : to.text) if (std::ranges::none_of(from.text, [&](const Overlay& a) { return same(a, o); })) fade(o, part), out.push_back(o);
    return out;
}

} // namespace mod::hd
