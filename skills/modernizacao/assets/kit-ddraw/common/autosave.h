// Automatic saves: a few files in rotation beside the saves of the game, each with the date, the place and a small picture.
#pragma once

#include <windows.h>

#include <cstdint>
#include <string>
#include <vector>

namespace mod {

struct Autosave {
    static constexpr int kFiles = 5, kPictureW = 160, kPictureH = 120;
    FILETIME when{};
    std::wstring place;
    std::vector<uint32_t> picture;           // kPictureW x kPictureH, 0xFFRRGGBB
    std::vector<uint8_t> state;              // what the game asked to keep; empty: there is no such save
};

// folder: where the files are, with a \ at the end.
std::vector<Autosave> read_autosaves(const std::wstring& folder); // the whole ones, the newest first
bool write_autosave(const std::wstring& folder, const Autosave& s); // in the place of a missing or damaged one, or of the oldest
std::vector<uint32_t> small_picture(const uint32_t* bgra);          // of a frame of 640x480

} // namespace mod
