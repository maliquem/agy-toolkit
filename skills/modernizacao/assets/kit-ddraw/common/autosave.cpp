#include "autosave.h"

#include "config.h"
#include "runtime_util.h"

#include <algorithm>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>

namespace mod {
namespace {

constexpr size_t kPoints = Autosave::kPictureW * Autosave::kPictureH;
struct Header {
    char mark[8] = {'M', 'O', 'D', 'A', 'U', 'T', 'O', '1'};
    uint32_t check = 0;                      // of everything after it
    FILETIME when{};
    wchar_t place[48] = {};
    uint32_t picture[kPoints] = {};
};                                           // then the state
constexpr size_t kChecked = offsetof(Header, when);

std::wstring file(const std::wstring& folder, int i) { return folder + L"MODAUTO" + std::to_wstring(i + 1) + L".DAT"; }

Autosave read(const std::wstring& path) {
    std::ifstream in(std::filesystem::path(path), std::ios::binary);
    const std::vector<char> all{std::istreambuf_iterator<char>(in), {}};
    static const Header good;
    Autosave s;
    if (all.size() <= sizeof(Header) || std::memcmp(all.data(), good.mark, sizeof(good.mark)) != 0) return s;
    const auto* bytes = reinterpret_cast<const uint8_t*>(all.data());
    const auto h = std::vector<Header>(1, *reinterpret_cast<const Header*>(bytes)); // too large for the stack of a game
    if (h[0].check != crc32_bytes(bytes + kChecked, all.size() - kChecked)) return s;
    s.when = h[0].when;
    const wchar_t* const end = std::find(h[0].place, std::end(h[0].place), L'\0');
    s.place.assign(std::find_if(h[0].place, end, [](wchar_t c) { return c != L' '; }), end); // early files kept the spaces that center the name
    s.picture.assign(h[0].picture, h[0].picture + kPoints);
    s.state.assign(bytes + sizeof(Header), bytes + all.size());
    return s;
}

} // namespace

std::vector<Autosave> read_autosaves(const std::wstring& folder) {
    std::vector<Autosave> out;
    for (int i = 0; i < Autosave::kFiles; ++i) if (Autosave s = read(file(folder, i)); !s.state.empty()) out.push_back(std::move(s));
    std::sort(out.begin(), out.end(), [](const Autosave& a, const Autosave& b) { return CompareFileTime(&a.when, &b.when) > 0; });
    return out;
}

bool write_autosave(const std::wstring& folder, const Autosave& s) {
    int to = 0;
    FILETIME oldest{~0u, ~0u};
    for (int i = 0; i < Autosave::kFiles; ++i) {
        FILETIME when = read(file(folder, i)).when; // 0: missing or damaged
        if (CompareFileTime(&when, &s.when) > 0) when = {1, 0}; // the clock of the computer was ahead that day: else it would never leave
        if (CompareFileTime(&when, &oldest) < 0) oldest = when, to = i;
    }
    std::vector<uint8_t> all(sizeof(Header) + s.state.size());
    auto& h = *new (all.data()) Header;
    h.when = s.when;
    s.place.copy(h.place, std::size(h.place) - 1);
    std::copy_n(s.picture.begin(), std::min(kPoints, s.picture.size()), h.picture);
    std::copy(s.state.begin(), s.state.end(), all.begin() + sizeof(Header));
    h.check = crc32_bytes(all.data() + kChecked, all.size() - kChecked);
    return replace_file(file(folder, to), all.data(), all.size());
}

std::vector<uint32_t> small_picture(const uint32_t* bgra) {
    std::vector<uint32_t> out(kPoints);
    constexpr int kStep = 640 / Autosave::kPictureW;
    static_assert(kStep == 480 / Autosave::kPictureH);
    for (size_t i = 0; i < kPoints; ++i) {
        const uint32_t* from = bgra + i / Autosave::kPictureW * kStep * 640 + i % Autosave::kPictureW * kStep;
        uint32_t sum[3] = {};
        for (int y = 0; y < kStep; ++y) for (int x = 0; x < kStep; ++x) for (int k = 0; k < 3; ++k) sum[k] += from[y * 640 + x] >> (8 * k) & 255;
        out[i] = 0xFF000000u | sum[2] / (kStep * kStep) << 16 | sum[1] / (kStep * kStep) << 8 | sum[0] / (kStep * kStep);
    }
    return out;
}

} // namespace mod
