// Checks without a game: colors of an 8-bit picture, transparent copies, the disc in a folder, the settings file
// the filters of the layers, and the text in high resolution.
#include "autosave.h"
#include "config.h"
#include "ddraw_com.h"
#include "disc.h"
#include "hd_text.h"
#include "input_mapper.h"
#include "menu.h"
#include "presenter.h"
#include "runtime_util.h"
#include "sound.h"

#include <windows.h>
#include <mmsystem.h>
#include <dsound.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#define CHECK(x) do { if (!(x)) { std::printf("FAILED line %d: %s\n", __LINE__, #x); std::exit(1); } } while (0)

using namespace mod;

constexpr size_t kKilledSize = 1 << 20;

// A video keeps its shape in any window, and a small one keeps its size. The size of the layer may change between two videos.
void check_films() {
    const auto is = [](SIZE s, int w, int h) { return s.cx == w && s.cy == h; };
    CHECK(is(film_size(544, 320, 1.7f), 544, 320) && is(film_size(544, 320, 1.8f), 576, 320));
    CHECK(is(film_size(544, 320, 4 / 3.0f), 544, 408) && is(film_size(200, 200, 4 / 3.0f), 640, 480));
    const Config c;
    Presenter p(c);
    CHECK(p.init(nullptr, 1920, 1080));
    const std::vector<uint32_t> ground(864 * 480, 0xFF000000);
    for (const auto& [w, h] : {std::pair{640, 480}, std::pair{569, 320}}) {
        const std::vector<uint32_t> white(static_cast<size_t>(w) * h, 0xFFFFFFFF);
        std::vector<uint8_t> out;
        int outW = 0, outH = 0;
        p.set_layer(white.data(), w, h, {0, 0, w, h});
        p.submit(ground.data(), 853);
        CHECK(p.capture(out, outW, outH) && out[(540 * 1920 + 960) * 4] == 255 && out[(1070 * 1920 + 1900) * 4] == 255);
    }
}

// A lost video card gives way to a new one with the same picture: the game, the layer and the menu.
void check_lost_card() {
    const Config c;
    Presenter p(c);
    CHECK(p.init(nullptr, 1280, 720));
    std::vector<uint32_t> frame(640 * 480), layer(1280 * 960), menu(200 * 100, 0xFF3060C0);
    for (size_t i = 0; i < frame.size(); ++i) frame[i] = 0xFF000000u | static_cast<uint32_t>(i * 2654435761u) >> 8;
    for (size_t i = 0; i < layer.size(); ++i) layer[i] = i % 1280 < 300 ? 0xFF20C040 : 0;
    p.set_menu(&menu, 500, 300, 200, 100);
    std::vector<uint8_t> before, after;
    int w = 0, h = 0;
    p.set_layer(layer.data(), 1280, 960, {0, 0, 1280, 960});
    p.submit(frame.data(), 640);
    CHECK(p.capture(before, w, h));
    p.lose_device_for_tests();
    Sleep(1100);                                         // it asks for a new one once a second
    p.set_layer(layer.data(), 1280, 960, {0, 0, 0, 0});
    p.submit(frame.data(), 640);
    CHECK(p.capture(after, w, h) && after == before);
    Presenter late(c);                                   // the layer given while there is no card is there when it comes
    late.set_layer(layer.data(), 1280, 960, {0, 0, 1280, 960});
    CHECK(late.init(nullptr, 1280, 720));
    late.set_menu(&menu, 500, 300, 200, 100);
    late.set_layer(layer.data(), 1280, 960, {0, 0, 0, 0});
    late.submit(frame.data(), 640);
    CHECK(late.capture(after, w, h) && after == before);
    CHECK(late.failures() == 0);
    CHECK(!late.init(nullptr, 20000, 20000) && !late.init(nullptr, 20000, 20000) && late.failures() == 2); // no card has pictures so large
    CHECK(late.init(nullptr, 1280, 720) && late.failures() == 0);
}

#if __has_include("pace_test.h")
#include "pace_test.h" // of each game: void check_pace()
#endif
#if __has_include("stats_test.h")
#include "stats_test.h"
#endif
#if __has_include("entries_test.h")
#include "entries_test.h"
#endif



// A made-up frame: scenery only with green, figures only with red and windows only with blue. A color out of its place is a leak.
void check_filters() {
    constexpr int kW = 640, kH = 480;
    std::vector<uint32_t> frame(kW * kH), scenery(kW * kH);
    std::vector<uint8_t> owner(kW * kH);
    for (int y = 0; y < kH; ++y) for (int x = 0; x < kW; ++x) {
        const int i = y * kW + x;
        const uint32_t light = 64 + (x * 37 + y * 91 + x * y * 7) % 160;
        owner[i] = x > 400 && y > 300 ? Presenter::Window : (x / 5 + y / 3) % 7 == 0 || (x * 31 + y * 17) % 53 == 0 ? Presenter::Figure : Presenter::Scenery;
        scenery[i] = 0xFF000000u | light << 8;
        frame[i] = 0xFF000000u | light << (owner[i] == Presenter::Window ? 0 : owner[i] == Presenter::Figure ? 16 : 8);
    }
    for (const auto& [outW, outH] : {std::pair{1920, 1080}, std::pair{2560, 1440}, std::pair{3840, 2160}, std::pair{1001, 777}}) for (const Filter grow : {Filter::Sharp, Filter::Nearest, Filter::Integer}) {
        Config c;
        c.filter = grow;
        c.textures = LayerFilter::Same;
        Presenter p(c);
        CHECK(p.init(nullptr, outW, outH));
        const auto draw = [&](bool alone) {
            std::vector<uint8_t> out;
            int w = 0, h = 0;
            p.set_owners(owner.data(), kW, alone ? scenery.data() : nullptr);
            p.submit(frame.data(), kW);
            CHECK(p.capture(out, w, h) && w == outW && h == outH);
            return out;
        };
        const std::vector<uint8_t> plain = draw(true);
        const Placement at = p.placement();
        for (int t = 0; t <= static_cast<int>(LayerFilter::Bilinear); ++t) for (int i = 0; i < static_cast<int>(LayerFilter::Bilinear); ++i) for (const bool alone : {true, false}) {
            if (t && i && t != i) continue;              // each one by itself, and both
            c.textures = static_cast<LayerFilter>(t);
            c.interfaceFilter = static_cast<LayerFilter>(i);
            const std::vector<uint8_t> out = draw(alone);
            if (!t && !i) { CHECK(out == plain); continue; }
            size_t changed = 0;
            for (int y = 0; y < outH; ++y) for (int x = 0; x < outW; ++x) {
                const uint8_t* const now = &out[(static_cast<size_t>(y) * outW + x) * 4], * const before = &plain[(static_cast<size_t>(y) * outW + x) * 4];
                const float fx = (x + 0.5f - at.x) / at.w * at.srcW, fy = (y + 0.5f - at.y) / at.h * kH;
                const bool out_of = fx < 0 || fy < 0 || fx >= kW || fy >= kH;
                if (!out_of && (std::abs(fx - std::round(fx)) < 0.01f || std::abs(fy - std::round(fy)) < 0.01f)) continue; // right between two points
                const int who = out_of ? Presenter::Figure : owner[static_cast<int>(fy) * kW + static_cast<int>(fx)];
                const bool filtered = (who == Presenter::Scenery && t) || (who == Presenter::Window && i);
                CHECK(now[3] == 255);
                if (!filtered) CHECK(std::memcmp(now, before, 4) == 0);
                else if (who == Presenter::Scenery) CHECK(now[0] == 0 && now[2] == 0 && now[1] > 0);
                else CHECK(now[1] == 0 && now[2] == 0 && now[0] > 0);
                changed += filtered && std::memcmp(now, before, 4) != 0;
            }
            CHECK(changed > 1000 || (t <= 2 && i <= 2) || at.h == kH); // the filter does something; at the size of the game there is nothing to do
        }
        c.crt = Crt::Aperture;                           // the old TV draws the whole picture: no filter of a layer with it
        const std::vector<uint8_t> tube = draw(true);
        c.textures = c.interfaceFilter = LayerFilter::Same;
        CHECK(draw(true) == tube);
    }
}

// Each letter 6 wide, in columns of 8.
void check_text_places() {
    using namespace mod::hd;
    const auto width = [](wchar_t c) { return c == L' ' ? 4.0f : c == L'W' ? 12.0f : 6.0f; };
    const auto put = [&](const std::wstring& line, Align align, float right = 0) {
        std::vector<int> cells;
        for (size_t i = 0; i <= line.size(); ++i) cells.push_back(80 + 8 * static_cast<int>(i));
        Pen pen;
        return place(line, cells, align, width, pen, {}, right);
    };
    auto s = put(L"ab cd", Align::Flow);
    CHECK(s[0].x == 80 && s[1].x == 86 && s[3].x == 96 && s[3].squeeze == 1);
    s = put(L"Iron    15", Align::Columns);              // the number stays in its columns, each digit in the middle
    CHECK(s[0].x == 80 && s[8].x == 80 + 64 + 1 && s[9].x == 80 + 72 + 1);
    s = put(L"WWWW  ab", Align::Columns);                // 48 wide in 48 less a space: narrower, and what follows is in its column
    CHECK(s[0].squeeze < 1 && s[3].x + 12 * s[3].squeeze <= 80 + 48 - 4 + 0.01f && s[6].x == 80 + 48);
    s = put(L"WWWW", Align::Flow, 120);                  // a sentence: up to the frame of the window, and not past it
    CHECK(s[3].x + 12 * s[3].squeeze <= 120.01f && s[3].x + 12 * s[3].squeeze > 119);
    for (const Align align : {Align::Columns, Align::Center}) { // a line of a list: the box around it is as wide as its columns, whatever room the window has
        s = put(L"Medium WWWWWWWWW", align, 400);
        CHECK(s[0].squeeze < 1 && s[0].x >= 80 - 3 && s[15].x + 12 * s[15].squeeze <= 80 + 16 * 8 + 3.01f);
        CHECK(put(L"Cure Vial", align, 400)[0].squeeze == 1);
    }
    s = put(L"WWWW", Align::Columns, -1);                // an icon comes next
    CHECK(s[3].x + 12 * s[3].squeeze <= 80 + 32 - 1 + 0.01f);
    s = put(L"  ab  ", Align::Center);
    CHECK(s[2].x == 80 + 16 + 2 && s[3].x == s[2].x + 6);
}

// Writes on a picture of 8 bits as a game does, then changes the picture and looks at what is still shown as text.
void check_text_presence() {
    using namespace mod::hd;
    constexpr int kW = 640, kH = 480, kGround = 3, kInk = 9, kOther = 7;
    std::vector<uint8_t> points(kW * kH, kGround), hidden;
    std::vector<uint32_t> frame;
    const Picture picture{points.data(), kW, 1};
    const auto fill = [&](int x, int y, int w, int h, uint8_t c) { for (int j = y; j < y + h; ++j) std::fill_n(points.begin() + j * kW + x, w, c); };
    const auto shown = [&] {
        frame.assign(kW * kH, 0);
        for (int i = 0; i < kW * kH; ++i) frame[i] = points[i];
        return compose(picture, frame.data(), 2, [](uint16_t p) { return static_cast<uint32_t>(p); }, hidden);
    };
    const auto write = [&](int x) {
        begin(Align::Flow);
        for (int i = 0; i < 3; ++i) before(picture, x + 8 * i, 100, 8, 16), fill(x + 8 * i + 2, 104, 3, 8, kInk), after(picture, static_cast<wchar_t>(L'a' + i));
        end();
    };
    CHECK(shown().empty());
    write(80);
    auto text = shown();
    CHECK(text.size() == 3 && text[0].color == kInk);
    CHECK(std::count(frame.begin(), frame.end(), kGround) == kW * kH); // the small letters are gone, the ground is back
    CHECK(std::count(hidden.begin(), hidden.end(), 1) == 0);
    CHECK(std::count(points.begin(), points.end(), kInk) == 3 * 24);   // the picture of the game is as it was
    fill(80, 100, 8, 16, kGround);                       // one letter erased
    CHECK(shown().size() == 2);
    fill(98, 100, 4, 16, kOther);                        // something over a part of another: the large letter does not go over it
    text = shown();
    CHECK(text.size() == 2 && hidden[108 * kW + 99] == 1 && hidden[108 * kW + 90] == 0 && frame[108 * kW + 99] == kOther);
    fill(0, 0, kW, kH, kGround);
    write(80);
    fill(99, 90, 40, 40, kOther);                        // a window over most of the last one: what shows of it is large too, and nothing goes over the window
    CHECK(shown().size() == 3 && frame[108 * kW + 98] == kGround && !hidden[108 * kW + 98] && hidden[108 * kW + 99] && hidden[108 * kW + 106] && !hidden[108 * kW + 94]);
    fill(0, 0, kW, kH, kOther);                          // another screen
    CHECK(shown().empty());
    fill(0, 0, kW, kH, kGround);
    write(80);
    forget(96, 100, 16, 16);                             // a letter that stays as the game drew it takes the place of the last one
    CHECK(shown().size() == 2 && frame[108 * kW + 99] == kInk);
    fill(0, 0, kW, kH, kGround);
    begin(Align::Flow);                                  // a sentence with a dot at the end
    for (int i = 0; i < 6; ++i) before(picture, 80 + 8 * i, 100, 8, 16), fill(82 + 8 * i, 104, i < 5 ? 3 : 1, i < 5 ? 8 : 2, kInk), after(picture, i < 5 ? L'a' : L'.');
    end();
    fill(0, 0, kW, kH, kOther);
    fill(122, 104, 1, 2, kInk);                          // another screen, that has the color of the text where the dot was
    CHECK(shown().empty());
    fill(0, 0, kW, kH, kGround);
    const auto sentence = [&](int count, wchar_t letter, int tall) {
        begin(Align::Flow);
        for (int i = 0; i < count; ++i) before(picture, 80 + 8 * i, 100, 8, 16), fill(82 + 8 * i, 104, 3, tall, kInk), after(picture, letter);
        end();
    };
    sentence(30, L'a', 8);                               // a line that passes the window: its end stays, below the next line, of letters much like its own
    CHECK(shown().size() == 30);
    fill(80, 100, 27 * 8, 16, kGround);
    sentence(20, L'b', 7);
    CHECK(shown().size() == 20 && frame[108 * kW + 80 + 28 * 8 + 3] == kInk);
    fill(0, 0, kW, kH, kGround);
    write(80);
    begin(Align::Flow);                                  // the next line, close below: it covers the foot of the letters
    for (int i = 0; i < 3; ++i) before(picture, 80 + 8 * i, 112, 8, 16), fill(82 + 8 * i, 118, 3, 7, kInk), after(picture, L'c');
    end();
    CHECK(shown().size() == 6);
    fill(0, 0, kW, kH, kGround);
    write(80);
    CHECK(shown().size() == 3);
    for (int i = 0; i < 4000; ++i) {                     // a clock that never stops, below a name written once
        begin(Align::Flow, {}, 0, true);
        before(picture, 80 + i % 50 * 8, 200 + i / 50 % 10 * 16, 8, 16);
        fill(80 + i % 50 * 8, 200 + i / 50 % 10 * 16, 8, 16, static_cast<uint8_t>(20 + i % 200)), after(picture, static_cast<wchar_t>(L'a' + i % 26));
        end();
    }
    fill(0, 200, kW, 160, kGround);
    CHECK(shown().size() == 3);
    fill(0, 0, kW, kH, kGround);
    begin(Align::Flow);
    before(picture, 80, 100, 8, 16), fill(82, 104, 3, 8, kInk), after(picture, L'a');
    before(picture, 88, 100, 8, 16), after(picture, L' ');
    end();
    std::replace(points.begin(), points.end(), uint8_t{kGround}, uint8_t{kOther}); // the map moved behind a sign half seen through
    CHECK(shown().size() == 1 && std::count(hidden.begin(), hidden.end(), 1) == 0); // the space does not cut the letter beside it
}

// Letters of 16 bits with a gradient and a shadow, a list written in the middle of a sentence, and a change of screen.
void check_text_changes() {
    using namespace mod::hd;
    constexpr int kW = 640, kH = 480;
    constexpr uint16_t kGround = 0x3186, kNew = 0x8410, kInk = 0xFFFF;
    constexpr Ramp kRamp{0xFFFF, 0x8410};
    std::vector<uint16_t> points(kW * kH, kGround);
    std::vector<uint32_t> frame;
    std::vector<uint8_t> hidden;
    const auto of = [](const std::vector<uint16_t>& p) { return Picture{reinterpret_cast<const uint8_t*>(p.data()), kW * 2, 2}; };
    const auto color = [](uint16_t p) { return 0xFF000000u | (p >> 11) << 19 | (p >> 5 & 63) << 10 | (p & 31) << 3; };
    const auto shown = [&] {
        frame.clear();
        for (const uint16_t p : points) frame.push_back(color(p));
        return compose(of(points), frame.data(), 2, color, hidden);
    };
    const auto letter = [&](int x, int y, wchar_t c) {
        before(of(points), x, y, 8, 16);
        for (int j = y + 4; j < y + 12; ++j) std::fill_n(points.begin() + j * kW + x + 2, 3, kInk), points[j * kW + x + 5] = 0;
        after(of(points), c, &kRamp);
    };
    const auto say = [&](int x, wchar_t c) { begin(Align::Flow, L""), letter(x, 200, c), end(); };
    say(80, L'W');
    begin(Align::Columns, {}, 0, true), letter(300, 100, L'x'), end(); // a list, before the sentence goes on
    say(88, L'i');
    auto text = shown();                                 // three shadows, then the letters
    CHECK(text.size() == 6 && text[0].color == 0xFF000000 && text[5].color == 0xFFFFFFFF);
    const auto left = [&](wchar_t c) { return std::ranges::max(text, {}, [&](const Overlay& o) { return o.y > 300 ? (c == L'i' ? o.x : -o.x) : -100000; }).x; };
    CHECK(left(L'i') - left(L'W') > 2 * 9);              // W is wider than its column: what comes next goes right after it, and not to its own column
    CHECK(std::count(frame.begin(), frame.end(), color(kGround)) == kW * kH);

    const std::vector<uint16_t> old = points, next(kW * kH, kNew);
    const RECT all{0, 0, kW, kH};
    const auto mix = [&](int part) {
        for (int i = 0; i < kW * kH; ++i) {
            const auto channel = [&](int shift, int mask) { return ((old[i] >> shift & mask) * (256 - part) + (next[i] >> shift & mask) * part) / 256 << shift; };
            points[i] = static_cast<uint16_t>(channel(11, 31) | channel(5, 63) | channel(0, 31));
        }
        points[206 * kW + 82] = 0xF800;                  // the pointer, over a letter
        change(of(old), of(next), all, part, 0);
        return shown();
    };
    text = mix(64);
    CHECK(text.size() == 6 && text[5].color >> 24 == 255 * 192 / 256);
    CHECK(frame[206 * kW + 83] == frame[0] || std::abs(static_cast<int>(frame[206 * kW + 83] & 255) - static_cast<int>(frame[0] & 255)) <= 8); // the small letter is not in the mixture
    CHECK(hidden[206 * kW + 82] == 1 && frame[206 * kW + 82] == color(0xF800) && std::count(hidden.begin(), hidden.end(), 1) == 1);
    CHECK(shown().empty());                              // a change is for one picture only

    points = old;
    for (uint16_t& p : points) p = static_cast<uint16_t>(std::max(0, (p >> 11) - 8) << 11 | std::max(0, (p >> 5 & 63) - 16) << 5 | std::max(0, (p & 31) - 8)); // darker
    change(of(old), {}, all, 0, -66);
    text = shown();
    CHECK(text.size() == 6 && text[5].color >> 24 == 255 && (text[5].color & 255) < 200 && (text[5].color & 255) > 150);
    forget(0, 0, kW, kH);

    points.assign(kW * kH, kGround);
    const std::vector<uint16_t> ground = points;
    for (int y = 300; y < 309; ++y) for (int x = 52; x < 98; x += 2) points[y * kW + x] = y < 305 ? 0xF800 : 0x001F; // a word drawn as a picture, red to blue
    title(of(ground), of(points), {50, 298, 100, 314}, {L"Item", 0.7f, 11});
    text = shown();
    CHECK(text.size() == 1 && std::count(frame.begin(), frame.end(), color(kGround)) == kW * kH);
    CHECK(text[0].x < 100 && text[0].x + text[0].sprite->w > 200 && std::abs(2 * text[0].x + text[0].sprite->w - 300) <= 2); // in the middle of its place
    uint32_t first = 0, last = 0;
    for (const uint32_t p : text[0].sprite->bgra) if (p >> 24 == 255 && p & 0xFFFFFF) first = first ? first : p, last = p;
    CHECK((first & 255) < 90 && (first >> 16 & 255) > 150 && (last & 255) > 150 && (last >> 16 & 255) < 90);
    const auto light = [](uint16_t p) { return static_cast<uint16_t>(((p >> 11) + 31) / 2 << 11 | ((p >> 5 & 63) + 63) / 2 << 5 | ((p & 31) + 31) / 2); };
    for (int y = 298; y < 314; ++y) for (int x = 94; x < 100; ++x) points[y * kW + x] = x < 98 ? light(points[y * kW + x]) : 0xFFFF; // a white box, and its light over the last letter
    for (int x = 50; x < 94; ++x) points[309 * kW + x] = 0xFFFF; // and a side of it right under the letters
    CHECK(shown().size() == 1 && frame[303 * kW + 94] == color(light(kGround)) && !hidden[303 * kW + 94] && hidden[303 * kW + 98] && frame[303 * kW + 98] == color(0xFFFF) && frame[308 * kW + 60] == color(kGround));
    points = ground;
    CHECK(shown().empty());
    for (int y = 300; y < 309; ++y) for (int x = 60; x < 80; x += 2) points[y * kW + x] = 0xFFFF;
    title(of(ground), of(points), {50, 298, 100, 314}, {.text = L"Item", .em = 0.7f, .base = 11, .snug = true});
    text = shown();
    int from = 1000, to = 0;                             // of the letters, in the middle line
    CHECK(text.size() == 1);
    for (const Overlay& o : text) for (int i = 0; i < o.sprite->w * o.sprite->h; ++i) if (o.sprite->bgra[i] >> 24 == 255 && o.sprite->bgra[i] & 0xFFFFFF) from = std::min(from, o.x + i % o.sprite->w), to = std::max(to, o.x + i % o.sprite->w);
    CHECK(from >= 2 * 58 && to <= 2 * 81 && to > from);  // no wider than the small ones, in a place with room
}

// The new file takes the place of the old one whole, or the old one stays as it was.
void check_replacing(const std::wstring& folder) {
    const std::wstring path = folder + L"\\save.dat", temp = path + L".tmp";
    const auto now = [&] {
        std::ifstream in(std::filesystem::path(path), std::ios::binary);
        return std::string(std::istreambuf_iterator<char>(in), {});
    };
    const auto put = [&](const std::string& s) { return replace_file(path, s.data(), s.size()); };
    CHECK(put(std::string(2560, 'a')) && now() == std::string(2560, 'a'));
    CHECK(put("short") && now() == "short" && GetFileAttributesW(temp.c_str()) == INVALID_FILE_ATTRIBUTES);
    CreateDirectoryW(temp.c_str(), nullptr); // the new file cannot be made
    CHECK(!put("lost") && now() == "short");
    RemoveDirectoryW(temp.c_str());
    const HANDLE busy = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr); // it is made, and cannot take the place
    CHECK(!put("lost") && now() == "short" && GetFileAttributesW(temp.c_str()) == INVALID_FILE_ATTRIBUTES);
    CloseHandle(busy);
    DeleteFileW(path.c_str());
}

// A run that ended in a crash is kept once, whatever comes after it.
void check_crash_record(const std::wstring& folder) {
    const std::wstring log = folder + L"\\run.log", kept = folder + L"\\mod_crash.log";
    const auto run = [&](const char* line) { RuntimeLogger::instance().set_log_path(log), RuntimeLogger::instance().logf("%s", line); };
    const auto text = [&] { std::ifstream in(kept.c_str(), std::ios::binary); return std::string{std::istreambuf_iterator<char>(in), {}}; };
    run("first"), run("UNHANDLED EXCEPTION");
    CHECK(text().empty());
    run("third"), run("fourth");
    CHECK(text() == "[mod] UNHANDLED EXCEPTION\n\n");
    RuntimeLogger::instance().set_log_path(L"");
    for (const std::wstring& f : {log, log + L".old", kept}) DeleteFileW(f.c_str());
}

void check_autosaves(const std::wstring& folder) {
    const auto path = [&](int i) { return folder + L"\\MODAUTO" + std::to_wstring(i) + L".DAT"; };
    const auto put = [&](uint32_t n) { return write_autosave(folder + L"\\", {{n, 0}, L"  Place " + std::to_wstring(n), std::vector<uint32_t>(160 * 120, n), std::vector<uint8_t>(2560, static_cast<uint8_t>(n))}); };
    const auto newest = [&] { std::wstring s; for (const Autosave& a : read_autosaves(folder + L"\\")) s += a.place.substr(6) + L" "; return s; };
    CHECK(newest().empty());
    for (uint32_t n = 1; n <= 7; ++n) CHECK(put(n));
    CHECK(newest() == L"7 6 5 4 3 "); // 1 and 2 gave their places
    const auto all = read_autosaves(folder + L"\\");
    CHECK(all[4].state == std::vector<uint8_t>(2560, 3) && all[4].picture[9] == 3 && all[4].when.dwLowDateTime == 3);
    { std::fstream f(std::filesystem::path(path(2)), std::ios::binary | std::ios::in | std::ios::out); f.seekp(90000 - 13000); f.put('x'); } // 7 is there
    CHECK(newest() == L"6 5 4 3 ");
    CHECK(put(8) && newest() == L"8 6 5 4 3 "); // the damaged one goes first
    std::filesystem::resize_file(path(1), 100);
    CHECK(newest() == L"8 5 4 3 ");
    CHECK(put(9999) && put(10) && newest() == L"10 8 5 4 3 "); // one from the future gives its place first
    for (int i = 1; i <= 5; ++i) DeleteFileW(path(i).c_str());
}

void check_clock() {
    GameClock c{0xFFFFFFF0u};
    CHECK(c.at(0xFFFFFFF0u, 3) == 0xFFFFFFF0u && c.at(0x10, 1) == 0x10);      // Windows starts again from 0 every 49 days
    CHECK(c.at(0x20, 3) == 0x40 && c.at(0x20, 1) == 0x40 && c.at(0x25, 1) == 0x45); // back to normal: it goes on from where it was
}

void check_log(const std::wstring& folder) {
    CHECK(RuntimeLogger::instance().set_log_path(folder + L"\\log.txt"));
    CHECK(!RuntimeLogger::instance().set_log_path(folder + L"\\no such folder\\log.txt"));
    RuntimeLogger::instance().set_log_path(L"");
}

// The program dies while it writes, many times: what is on the disc is always one of the whole files, the old or the new.
void check_killed_writes(const std::wstring& folder) {
    const std::wstring path = folder + L"\\killed.dat";
    wchar_t self[MAX_PATH] = {};
    GetModuleFileNameW(nullptr, self, MAX_PATH);
    CHECK(replace_file(path, std::string(kKilledSize, 'a').data(), kKilledSize));
    char last = 'a';
    int changed = 0;
    for (int i = 0; i < 40; ++i) {
        std::wstring line = L"\"" + std::wstring(self) + L"\" write \"" + path + L"\"";
        STARTUPINFOW si{};
        si.cb = sizeof(si);
        PROCESS_INFORMATION pi{};
        const auto written = [&] { WIN32_FILE_ATTRIBUTE_DATA d{}; GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &d); return d.ftLastWriteTime; };
        const FILETIME before = written();
        CHECK(CreateProcessW(nullptr, line.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi));
        for (int wait = 0; wait < 5000; ++wait) {        // until it has begun
            if (const FILETIME now = written(); CompareFileTime(&now, &before)) break;
            Sleep(1);
        }
        Sleep(i * 7 % 40);
        TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, INFINITE);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        std::ifstream in(std::filesystem::path(path), std::ios::binary);
        const std::string all{std::istreambuf_iterator<char>(in), {}};
        CHECK(all.size() == kKilledSize && all.find_first_not_of(all[0]) == std::string::npos);
        changed += std::exchange(last, all[0]) != all[0];
    }
    CHECK(changed > 10);                                 // it was really writing
    DeleteFileW(path.c_str());
    DeleteFileW((path + L".tmp").c_str());
}

// The volumes of the player go over the ones of the game, and the game never sees them. Nothing is played.
void check_sound() {
    const auto midi = [](std::vector<BYTE> bytes, float music) { sound::set(music, 1, true); sound::scale_midi(bytes.data(), bytes.size()); return bytes; };
    using Bytes = std::vector<BYTE>;
    CHECK(midi({0xB3, 7, 100, 7, 80, 10, 100}, 0.25f) == Bytes({0xB3, 7, 50, 7, 40, 10, 100})); // the synthesizer squares it; the status is not said again
    CHECK(midi({7}, 0) == Bytes({7}) && midi({100, 0x93, 7, 100}, 0) == Bytes({0, 0x93, 7, 100})); // in two blocks; a note
    CHECK(midi({0xF0, 7, 100, 0xF7, 0xB0, 7, 0xF8, 100}, 1) == Bytes({0xF0, 7, 100, 0xF7, 0xB0, 7, 0xF8, 100}));
    sound::set(1, 1, false);
    CHECK(sound::gain(1) == 0 && sound::gain(0.5f) == -602 && sound::gain(0) == DSBVOLUME_MIN && sound::gain(0.00001f) == DSBVOLUME_MIN);
    const auto effect_or_music = [](DWORD flags, DWORD) { return !(flags & DSBCAPS_STATIC); };
    WAVEFORMATEX wave{WAVE_FORMAT_PCM, 2, 44100, 176400, 4, 16, 0};
    DSBUFFERDESC d{};
    d.dwSize = sizeof(d);
    d.dwBufferBytes = 17640;
    d.lpwfxFormat = &wave;
    IDirectSound *plain = nullptr, *ds = nullptr;
    IDirectSoundBuffer *first = nullptr, *music = nullptr, *effect = nullptr, *copy = nullptr;
    d.dwFlags = DSBCAPS_CTRLVOLUME;
    if (FAILED(sound::create(nullptr, &plain, nullptr, nullptr)) || FAILED(plain->SetCooperativeLevel(GetDesktopWindow(), DSSCL_NORMAL)) || FAILED(plain->CreateSoundBuffer(&d, &first, nullptr))) return void(std::puts("no sound device: the volumes were not checked"));
    const auto real = reinterpret_cast<HRESULT(WINAPI*)(IDirectSoundBuffer*, LONG*)>((*reinterpret_cast<void***>(first))[6]); // before it is answered
    const auto heard = [&](IDirectSoundBuffer* b) { LONG v = 1; real(b, &v); return v; };
    const auto told = [](IDirectSoundBuffer* b) { LONG v = 1; b->GetVolume(&v); return v; };
    CHECK(SUCCEEDED(sound::create(nullptr, &ds, nullptr, effect_or_music)) && SUCCEEDED(ds->SetCooperativeLevel(GetDesktopWindow(), DSSCL_NORMAL)));
    sound::set(0.5f, 1, false);
    CHECK(SUCCEEDED(ds->CreateSoundBuffer(&d, &music, nullptr)) && heard(music) == -602 && told(music) == 0);
    d.dwFlags = DSBCAPS_STATIC;                          // it cannot change its volume: it can now
    CHECK(SUCCEEDED(ds->CreateSoundBuffer(&d, &effect, nullptr)) && heard(effect) == 0);
    CHECK(SUCCEEDED(music->SetVolume(-1000)) && heard(music) == -1602 && told(music) == -1000);
    CHECK(SUCCEEDED(ds->DuplicateSoundBuffer(effect, &copy)));
    sound::set(1, 0, false);
    CHECK(heard(music) == -1000 && heard(effect) == DSBVOLUME_MIN && heard(copy) == DSBVOLUME_MIN && told(copy) == 0);
    sound::set(1, 1, false);
    sound::set_front(false);
    CHECK(heard(music) == DSBVOLUME_MIN && heard(effect) == DSBVOLUME_MIN && told(music) == -1000);
    sound::set(1, 1, true);
    CHECK(heard(music) == -1000 && heard(effect) == 0);
    sound::set_front(true);
    CHECK(copy->Release() == 0 && effect->Release() == 0 && music->Release() == 0 && first->Release() == 0);
    sound::set(0.3f, 0.3f, false);                       // the freed ones are not touched
    ds->Release();
    plain->Release();
}

// In HDR the screen gets light instead of colors: 1 is 80 candelas, and the white of the game is as bright as asked. Without a screen in HDR,
// or with the option off, not a bit of the picture changes, and a photo never does.
void check_hdr() {
    std::vector<uint32_t> frame(640 * 480), menu(100 * 50, 0xEC204060);
    for (size_t i = 0; i < frame.size(); ++i) frame[i] = 0xFF000000u | static_cast<uint32_t>(i * 2654435761u) >> 8;
    constexpr uint32_t kKnown[] = {0xFF000000, 0xFFFFFFFF, 0xFF808080, 0xFF0A0A0A, 0xFFFF0000};
    std::copy(std::begin(kKnown), std::end(kKnown), frame.begin());
    Config c;
    std::vector<uint8_t> usual, now, light;
    int w = 0, h = 0;
    for (const bool graded : {false, true}) {
        c.saturation = graded ? 1.3f : 1.0f;
        c.hdr = false;
        Presenter p(c);
        CHECK(p.init(nullptr, 640, 480));
        p.set_menu(&menu, 300, 200, 100, 50);
        p.submit(frame.data(), 640);
        CHECK(p.capture(usual, w, h));
        c.hdr = true;                                    // this screen has none
        CHECK(p.capture(now, w, h) && now == usual && !p.in_hdr() && !p.capture_hdr_for_tests(light));
        p.set_hdr_screen(true);
        for (const float white : {80.0f, 200.0f, 480.0f}) {
            c.hdrWhite = white;
            CHECK(p.capture(now, w, h) && now == usual && p.in_hdr() && p.capture_hdr_for_tests(light) && light.size() == 640 * 480 * 8);
            const auto* const half = reinterpret_cast<const uint16_t*>(light.data());
            const auto value = [&](int point, int color) { const int v = half[point * 4 + color], e = v >> 10 & 31; return e ? std::ldexp((v & 1023) + 1024.0f, e - 25) : std::ldexp(v & 1023, -24); };
            const auto near_to = [&](float a, float b) { return std::abs(a - b * white / 80) <= b * white / 80 * 0.005f; };
            if (!graded) CHECK(value(0, 0) == 0 && near_to(value(1, 0), 1) && near_to(value(1, 2), 1) && near_to(value(2, 1), 0.21586f) && near_to(value(3, 1), 0.0030353f) && near_to(value(4, 0), 1) && value(4, 1) == 0);
            for (int i = 0; i < 640 * 480; i += 97) for (int k = 0; k < 3; ++k) { // any point: the light of what the photo has
                const float s = usual[i * 4 + 2 - k] / 255.0f;
                CHECK(near_to(value(i, k), s <= 0.04045f ? s / 12.92f : std::pow((s + 0.055f) / 1.055f, 2.4f)));
            }
        }
        c.hdr = false;
        CHECK(p.capture(now, w, h) && now == usual && !p.in_hdr());
    }
    const HWND hwnd = CreateWindowExW(0, L"STATIC", L"", WS_POPUP, 0, 0, 640, 480, nullptr, nullptr, nullptr, nullptr); // nobody sees it
    Presenter p(c);
    CHECK(p.init(hwnd, 640, 480));
    p.set_hdr_screen(true);
    for (const bool on : {true, false, true}) {
        c.hdr = on;
        p.submit(frame.data(), 640);
        CHECK(p.in_hdr() == on && p.capture(now, w, h));
    }
    c.hdr = false;
    c.saturation = 1;
    CHECK(p.capture(now, w, h));
    Presenter memory(c);
    CHECK(memory.init(nullptr, 640, 480));
    memory.submit(frame.data(), 640);
    CHECK(memory.capture(usual, w, h) && now == usual);
}

// With the card lost, the screen still has HDR: the picture comes back in it. And another thread than the one of the window never changes what
// the window is made of: it asks once, and goes on with the picture as it was.
void check_remake() {
    const HWND hwnd = CreateWindowExW(0, L"STATIC", L"", WS_POPUP, 0, 0, 640, 480, nullptr, nullptr, nullptr, nullptr);
    const std::vector<uint32_t> frame(640 * 480, 0xFF204060);
    Config c;
    c.hdr = true;
    Presenter p(c);
    p.set_hdr_screen(true);
    p.set_window(hwnd, WM_APP);
    CHECK(p.init(hwnd, 640, 480) && p.in_hdr());
    p.lose_device_for_tests();
    p.resize(800, 600);
    Sleep(1100);
    p.submit(frame.data(), 640);
    CHECK(p.in_hdr());

    std::vector<uint8_t> bgra;
    int w = 0, h = 0;
    const auto elsewhere = [&] {
        std::thread([&] { for (int i = 0; i < 3; ++i) p.submit(frame.data(), 640); }).join();
        MSG m;
        int asked = 0;
        while (PeekMessageW(&m, hwnd, WM_APP, WM_APP, PM_REMOVE)) ++asked;
        return asked;
    };
    CHECK(elsewhere() == 0);
    for (const bool on : {false, true, false}) {
        c.hdr = on;
        CHECK(elsewhere() == 1 && p.in_hdr() == !on);
        p.remake();
        CHECK(p.in_hdr() == on && elsewhere() == 0);
    }
    p.lose_device_for_tests();
    Sleep(1100);
    CHECK(elsewhere() == 1);
    p.remake();
    CHECK(elsewhere() == 0 && p.capture(bgra, w, h) && w == 800);
}

// The same window gets a new swap chain each time the card is lost. Nobody sees this window.
void check_same_window() {
    const HWND hwnd = CreateWindowExW(0, L"STATIC", L"", WS_POPUP, 0, 0, 640, 480, nullptr, nullptr, nullptr, nullptr);
    const Config c;
    Presenter p(c);
    const std::vector<uint32_t> frame(640 * 480, 0xFF204060);
    std::recursive_mutex drawing;
    std::function<bool(std::vector<uint8_t>&)> photo;    // still being written: it keeps the old card
    for (int i = 0; i < 4; ++i) {
        CHECK(p.init(hwnd, 640, 480));
        CHECK(p.flips());                                // and not the slower way of old Windows, that comes when the first fails
        p.submit(frame.data(), 640);
        photo = p.copy(drawing);
    }
}

// What the menu of the mod hears from the gamepad never reaches the game, not even when the button is still held as the menu closes.
void check_pad_menu() {
    using mod_common::PadButton;
    static WORD held = 0;
    static bool there = true;
    constexpr WORD kUp = 0x1, kStart = 0x10, kBack = 0x20, kA = 0x1000, kB = 0x2000;
    mod_common::XInputGamepad pad;
    struct Fake {
        static DWORD WINAPI state(DWORD slot, mod_common::XInputStateData* s) {
            s->gamepad.wButtons = held;
            return slot == 0 && there ? ERROR_SUCCESS : ERROR_DEVICE_NOT_CONNECTED;
        }
    };
    pad.set_get_state_fn_for_tests(&Fake::state);
    uint64_t now = 0;
    const auto poll = [&](WORD buttons, bool menu) { held = buttons; return pad.poll(now += 16, 0.016f, menu); };
    const auto game = [](const mod_common::XInputPollOutput& o, PadButton b) { return o.down[static_cast<size_t>(b)]; };
    const auto none = [](const mod_common::XInputPollOutput& o) { return std::find(o.down.begin(), o.down.end(), true) == o.down.end(); };
    CHECK(game(poll(kUp, false), PadButton::DPadUp));
    auto o = poll(kStart | kBack, false); // opens it
    CHECK(o.toggleMenuChord && none(o) && none(poll(kStart | kBack, true)) && none(poll(0, true)));
    o = poll(kB, true); // closes it, and stays held
    CHECK(o.navCount == 1 && none(o) && none(poll(kB, false)));
    o = poll(kB | kA, false); // another button is already the game's
    CHECK(game(o, PadButton::A) && !game(o, PadButton::B));
    CHECK(none(poll(0, false)) && game(poll(kB, false), PadButton::B) && none(poll(0, false)));
    CHECK(none(poll(kUp, true)) && none(poll(kUp, false)) && none(poll(0, false)) && game(poll(kUp, false), PadButton::DPadUp)); // a direction held as it closes
    CHECK(none(poll(0, true)));
    o = poll(kStart | kBack, true); // closes it with the buttons that open it
    CHECK(o.toggleMenuChord && none(o) && none(poll(kStart | kBack, false)) && none(poll(kStart, false)) && none(poll(0, false)) && game(poll(kStart, false), PadButton::Start));
    CHECK(none(poll(kB, true)));
    there = false; // goes away with the menu open and a button held
    CHECK(!poll(kB, true).connected && none(poll(kB, false)));
    there = true;
    now += 60000;
    CHECK(game(poll(kB, false), PadButton::B));
}

// A save is loaded by two presses of Enter, and not by holding it. The arrows go on while they are held.
void check_menu_keys() {
    Config c;
    Menu m(c);
    m.set_features({.saves = true});
    m.set_screen(1280, 720, 1920, 1080);
    m.set_saves({Autosave{}, Autosave{}});
    m.toggle();
    m.on_key(VK_PRIOR, false);                           // from the first page to the last: the saves
    m.on_key(VK_DOWN, false);
    m.on_key(VK_RETURN, false);
    for (int i = 0; i < 5; ++i) m.on_key(VK_RETURN, false, true);
    CHECK(!m.take_chosen());
    m.on_key(VK_RETURN, false);
    CHECK(m.take_chosen());
    m.on_key(VK_NEXT, false);                            // the first page
    m.on_key(VK_DOWN, false);
    CHECK(!m.on_key(VK_RETURN, false, true) && c.fullscreen && m.on_key(VK_RETURN, false) && !c.fullscreen);
    m.on_key(VK_UP, false, true);
    m.on_key(VK_DOWN, false, true);
    CHECK(m.on_key(VK_RIGHT, false, true) && c.fullscreen);
    m.on_key(VK_ESCAPE, false, true);
    CHECK(m.is_open());
    m.set_features({.layers = true, .text = true, .smooth = true});
    CHECK(m.profile() == 1);                             // a new configuration is the recommended one
    m.on_key(VK_UP, false);                              // the profiles
    m.on_key(VK_LEFT, false);
    CHECK(m.profile() == 0 && !c.smooth);
    c.fastSpeed = 3;
    m.on_key(VK_RIGHT, false);
    CHECK(c.textures == LayerFilter::Sharp && c.interfaceFilter == LayerFilter::Same && c.hdText && c.smooth);
    m.on_key(VK_RIGHT, false);
    CHECK(c.textures == LayerFilter::Fsr && c.interfaceFilter == LayerFilter::Fsr && c.hdText && c.smooth && c.filter == Filter::Sharp);
    m.on_key(VK_RIGHT, false);
    CHECK(c.textures == LayerFilter::Same && c.interfaceFilter == LayerFilter::Same && !c.hdText && !c.smooth && c.fastSpeed == 3);
    // OK and Cancel keep at least one key
    const auto ok = [&] { for (int a = 0; a < kActionCount; ++a) if (kActions[a].origVk == VK_RETURN) return a; return 0; }();
    m.open_tab(Menu::Controls);
    for (int i = 0; i < ok; ++i) m.on_key(VK_DOWN, false);
    CHECK(!m.on_key(VK_DELETE, false) && c.controls.slots[ok].keys[0] == VK_RETURN);
    m.on_key(VK_UP, false);
    m.on_key(VK_RETURN, false);                          // the action above asks for the key of OK
    CHECK(!m.on_key(VK_RETURN, false) && c.controls.slots[ok].keys[0] == VK_RETURN && c.controls.slots[ok - 1].keys[0] != VK_RETURN);
}

int main(int argc, char** argv) {
    if (argc == 3 && std::strcmp(argv[1], "write") == 0) for (unsigned n = GetTickCount();; ++n) {
        const std::string all(kKilledSize, static_cast<char>('a' + n % 26));
        replace_file(std::filesystem::path(argv[2]).wstring(), all.data(), all.size());
    }
    check_clock();
    check_pad_menu();
    check_menu_keys();
    std::vector<uint32_t> shown;
    int frames = 0;
    DirectDrawCallbacks cb;
    cb.onPresentFrame = [&](const uint32_t* p, int w, int h) { shown.assign(p, p + w * h); ++frames; };
    IDirectDraw* dd = nullptr;
    CHECK(SUCCEEDED(create_ddraw_proxy(cb, reinterpret_cast<void**>(&dd))));
    dd->SetDisplayMode(640, 480, 8);
    DDSURFACEDESC d{};
    d.dwSize = sizeof(d);
    d.dwFlags = DDSD_CAPS | DDSD_BACKBUFFERCOUNT;
    d.ddsCaps.dwCaps = DDSCAPS_PRIMARYSURFACE | DDSCAPS_FLIP | DDSCAPS_COMPLEX;
    d.dwBackBufferCount = 1;
    IDirectDrawSurface *front = nullptr, *back = nullptr, *extra = nullptr;
    CHECK(SUCCEEDED(dd->CreateSurface(&d, &front, nullptr)));
    DDSCAPS caps{DDSCAPS_BACKBUFFER};
    CHECK(SUCCEEDED(front->GetAttachedSurface(&caps, &back)));
    PALETTEENTRY colors[256]{};
    colors[7] = {10, 20, 30, 0};
    colors[9] = {200, 100, 50, 0};
    IDirectDrawPalette* palette = nullptr;
    CHECK(SUCCEEDED(dd->CreatePalette(DDPCAPS_8BIT, colors, &palette, nullptr)));
    front->SetPalette(palette);

    DDBLTFX fx{};
    fx.dwSize = sizeof(fx);
    fx.dwFillColor = 7;
    back->Blt(nullptr, nullptr, nullptr, DDBLT_COLORFILL, &fx);
    front->Blt(nullptr, back, nullptr, 0, nullptr);
    CHECK(shown.size() == 640 * 480 && shown[0] == 0xFF0A141E && shown.back() == 0xFF0A141E);

    DDSURFACEDESC e{};
    e.dwSize = sizeof(e);
    e.dwFlags = DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT;
    e.ddsCaps.dwCaps = DDSCAPS_OFFSCREENPLAIN;
    e.dwWidth = 3;
    e.dwHeight = 1;
    CHECK(SUCCEEDED(dd->CreateSurface(&e, &extra, nullptr)));
    CHECK(SUCCEEDED(extra->Lock(nullptr, &e, 0, nullptr)) && e.ddpfPixelFormat.dwRGBBitCount == 8 && e.lPitch == 4);
    std::memcpy(e.lpSurface, "\xFF\x09\xFF", 3);
    extra->Unlock(nullptr);
    DDCOLORKEY key{0xFF, 0xFF};
    extra->SetColorKey(DDCKEY_SRCBLT, &key);
    front->BltFast(638, 479, extra, nullptr, DDBLTFAST_SRCCOLORKEY); // only two columns fit
    CHECK(shown[640 * 479 + 638] == 0xFF0A141E && shown[640 * 479 + 639] == 0xFFC86432);

    const int before = frames;
    colors[7] = {1, 2, 3, 0};
    palette->SetEntries(0, 7, 1, &colors[7]); // a fade shows without drawing
    CHECK(frames == before + 1 && shown[0] == 0xFF010203);
    void* three = nullptr;
    CHECK(SUCCEEDED(front->QueryInterface({0xDA044E00, 0x69B2, 0x11D0, {0xA1, 0xD5, 0, 0xAA, 0, 0xB8, 0xDF, 0xBB}}, &three)));

    CHECK(!disc::letter());
    wchar_t temp[MAX_PATH] = {};
    GetTempPathW(MAX_PATH, temp);
    const std::wstring folder = std::wstring(temp) + L"mod_self_test_" + std::to_wstring(GetCurrentProcessId()); // two may run at the same time
    CreateDirectoryW(folder.c_str(), nullptr);
    disc::mount(folder, "GAME_CD", L"file.dat");
    CHECK(!disc::letter()); // the file is missing: no disc
    CloseHandle(CreateFileW((folder + L"\\file.dat").c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr));
    disc::mount(folder, "GAME_CD", L"file.dat");
    const std::string root = std::string(1, disc::letter()) + ":\\";
    char label[15] = {};
    CHECK(disc::letter() && disc::DriveType(root.c_str()) == DRIVE_CDROM);
    CHECK(disc::VolumeInformation(root.c_str(), label, sizeof(label), nullptr, nullptr, nullptr, nullptr, 0) && std::strcmp(label, "GAME_CD") == 0);
    CHECK(disc::Attributes((root + "file.dat").c_str()) != INVALID_FILE_ATTRIBUTES);
    CHECK(disc::OpenFile((root + "file.dat").c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr) == INVALID_HANDLE_VALUE);
    CHECK(disc::real_path("C:\\x.dat") == L"C:\\x.dat");
    DeleteFileW((folder + L"\\file.dat").c_str());
    const std::wstring far_ = folder + L"\\\u0416\u6F22\u05D0";
    CreateDirectoryW(far_.c_str(), nullptr);
    CHECK(ansi_path(L"C:\\Windows") == "C:\\Windows");
    CHECK(ansi_path(far_).empty() || GetFileAttributesA(ansi_path(far_).c_str()) != INVALID_FILE_ATTRIBUTES); // never a name with "?"
    RemoveDirectoryW(far_.c_str());
    check_replacing(folder);
    check_autosaves(folder);
    check_crash_record(folder);
    check_log(folder);
    check_killed_writes(folder);
    RemoveDirectoryW(folder.c_str());

    Config c;
    c.discFolder = "D:\\Discs\\GAME";
    CHECK(parse_config(config_text(c)).discFolder == c.discFolder && parse_config("").discFolder.empty());
    c.discFolder = "D:\\Discs; old\\GAME";
    CHECK(parse_config(config_text(c)).discFolder == c.discFolder);
    for (int vk = 1; vk < 256; ++vk) {                   // each key is the same after the game opens again
        const uint16_t key = mod_common::normalize_bind_vk(static_cast<uint16_t>(vk));
        if (mod_common::is_reserved_system_key(key)) continue;
        c.controls.slots[0].keys[0] = key;
        CHECK(parse_config(config_text(c)).controls.slots[0].keys[0] == key);
    }
    c.controls = default_controls();
    c.textures = LayerFilter::Bilinear;
    c.interfaceFilter = LayerFilter::Fsr;
    CHECK(parse_config(config_text(c)).textures == c.textures && parse_config(config_text(c)).interfaceFilter == c.interfaceFilter);
    CHECK(parse_config("interface_filter=bilinear").interfaceFilter == LayerFilter::Same && parse_config("").textures == LayerFilter::Sharp);
    const Config odd = parse_config(std::string("\0\xFF=\x01\nfullscreen=perhaps\nwindow_width=-9\ntext_size=nan\ncrt=99\n=\nact_ok_keys=,,,\n[scr", 83));
    CHECK(odd.fullscreen == Config{}.fullscreen && odd.windowW == 640 && odd.textSize == 1 && odd.crt == Crt::Off);
    check_text_places();
    check_text_presence();
    check_text_changes();
    CHECK(parse_config("").smooth && !parse_config("smooth_motion=0").smooth);
    CHECK(!parse_config("hd_text=0").hdText && parse_config("text_font=Constantia").textFont == "Constantia");
    CHECK(parse_config("").musicVolume == 1 && !parse_config("").soundBehind && parse_config("music_volume=0.5\neffects_volume=7\nsound_behind_windows=1").musicVolume == 0.5f);
    check_sound();
    check_filters();
    check_films();
#if __has_include("pace_test.h")
    check_pace();
#endif
#if __has_include("stats_test.h")
    check_stats();
#endif
#if __has_include("entries_test.h")
    check_entries();
#endif
    check_lost_card();
    check_same_window();
    check_hdr();
    check_remake();
    std::puts("ok");
}
