#include "config.h"

#include "common_str.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <sstream>

namespace mod {
namespace {

using mod_common::lower_ascii;
using mod_common::trim_ascii;

int number(const std::string& v, int fallback, int lo, int hi) {
    char* end = nullptr;
    const long n = std::strtol(v.c_str(), &end, 10);
    return end == v.c_str() ? fallback : static_cast<int>(std::clamp<long>(n, lo, hi));
}

float number(const std::string& v, float fallback, float lo, float hi) {
    char* end = nullptr;
    const float n = std::strtof(v.c_str(), &end);
    return end == v.c_str() || !std::isfinite(n) ? fallback : std::clamp(n, lo, hi);
}

template <size_t N> int choice(const std::string& v, int fallback, const char* const (&names)[N]) {
    for (size_t i = 0; i < N; ++i) if (lower_ascii(v) == names[i]) return static_cast<int>(i);
    return fallback;
}

constexpr const char* kCrts[] = {"off", "shadow", "aperture", "arcade"};
constexpr const char* kFastKeys[] = {"hold", "toggle"};
constexpr const char* kSides[] = {"black", "blur"};
constexpr const char* kFilters[] = {"sharp", "nearest", "integer"}; // "smooth" and "pixels" of older versions: sharp
constexpr const char* kLayerFilters[] = {"same", "nearest", "sharp", "bicubic", "fsr1", "bilinear"};

} // namespace

Config parse_config(const std::string& text) {
    Config c;
    std::istringstream in(text);
    for (std::string line; std::getline(in, line);) {
        if (trim_ascii(line).starts_with(';')) continue; // only there: a folder may have one in its name
        const size_t eq = line.find('=');
        if (eq == std::string::npos) continue;
        const std::string key = lower_ascii(trim_ascii(line.substr(0, eq))), v = trim_ascii(line.substr(eq + 1));
        if (key == "fullscreen") c.fullscreen = number(v, c.fullscreen, 0, 1);
        else if (key == "window_width") c.windowW = number(v, c.windowW, 640, 7680);
        else if (key == "window_height") c.windowH = number(v, c.windowH, 480, 4320);
        else if (key == "screen_sides") c.blurSides = choice(v, c.blurSides, kSides);
        else if (key == "hdr_output") c.hdr = number(v, c.hdr, 0, 1);
        else if (key == "hdr_white") c.hdrWhite = number(v, c.hdrWhite, 80.0f, 480.0f);
        else if (key == "screen_filter") c.filter = static_cast<Filter>(choice(v, static_cast<int>(c.filter), kFilters));
        else if (key == "textures_filter") c.textures = static_cast<LayerFilter>(choice(v, static_cast<int>(c.textures), kLayerFilters));
        else if (key == "interface_filter") { if (const auto f = static_cast<LayerFilter>(choice(v, static_cast<int>(c.interfaceFilter), kLayerFilters)); f != LayerFilter::Bilinear) c.interfaceFilter = f; }
        else if (key == "hd_text") c.hdText = number(v, c.hdText, 0, 1);
        else if (key == "text_font") { if (!v.empty()) c.textFont = v; }
        else if (key == "text_size") c.textSize = number(v, c.textSize, 0.8f, 1.1f);
        else if (key == "fast_speed") c.fastSpeed = number(v, c.fastSpeed, 2, 3);
        else if (key == "fast_key") c.fastHold = choice(v, !c.fastHold, kFastKeys) == 0;
        else if (key == "smooth_motion") c.smooth = number(v, c.smooth, 0, 1);
        else if (key == "autosave") c.autosave = number(v, c.autosave, 0, 1);
        else if (key == "music_volume") c.musicVolume = number(v, c.musicVolume, 0.0f, 1.0f);
        else if (key == "effects_volume") c.effectsVolume = number(v, c.effectsVolume, 0.0f, 1.0f);
        else if (key == "sound_behind_windows") c.soundBehind = number(v, c.soundBehind, 0, 1);
        else if (key == "disc_folder") c.discFolder = v;
        else if (key == "stick_deadzone") c.stickDeadzone = number(v, c.stickDeadzone, 0.04f, 0.44f);
        else if (key == "pointer_speed") c.pointerSpeed = number(v, c.pointerSpeed, 0.2f, 2.2f);
        else if (key == "crt") c.crt = static_cast<Crt>(choice(v, static_cast<int>(c.crt), kCrts));
        else if (key == "crt_scanlines") c.scanlines = number(v, c.scanlines, 0.0f, 1.0f);
        else if (key == "crt_mask") c.mask = number(v, c.mask, 0.0f, 1.0f);
        else if (key == "crt_bloom") c.bloom = number(v, c.bloom, 0.0f, 0.5f);
        else if (key == "crt_sharpness") c.sharpness = number(v, c.sharpness, 1.0f, 5.0f);
        else if (key == "crt_curvature") c.curvature = number(v, c.curvature, 0.0f, 0.08f);
        else if (key == "crt_brightness") c.brightness = number(v, c.brightness, 0.8f, 1.4f);
        else if (key == "color_correction") c.color = number(v, c.color, 0, 1);
        else if (key == "color_brightness") c.light = number(v, c.light, 0.5f, 1.5f);
        else if (key == "color_contrast") c.contrast = number(v, c.contrast, 0.5f, 1.5f);
        else if (key == "color_saturation") c.saturation = number(v, c.saturation, 0.0f, 2.0f);
        else if (key == "color_gamma") c.gamma = number(v, c.gamma, 0.5f, 1.5f);
        else if (key == "color_temperature") c.warmth = number(v, c.warmth, -1.0f, 1.0f);
        else mod_common::parse_controls_ini_kv(c.controls, kActions, kActionCount, key, v);
    }
    return c;
}

std::string config_text(const Config& c) {
    std::ostringstream o;
    o << "; " << kGameTitle << ". The settings menu of the game (Home" << (mod_common::g_secondMenuKey ? " or F1" : "") << ") changes all of this but the font and the folder of the disc.\n\n"
      << "[screen]\n"
      << "fullscreen=" << c.fullscreen << "\nwindow_width=" << c.windowW << "\nwindow_height=" << c.windowH
      << "\nscreen_filter=" << kFilters[static_cast<int>(c.filter)] << "\ntextures_filter=" << kLayerFilters[static_cast<int>(c.textures)]
      << "\ninterface_filter=" << kLayerFilters[static_cast<int>(c.interfaceFilter)] << "\nscreen_sides=" << kSides[c.blurSides] << "\nhdr_output=" << c.hdr << "\nhdr_white=" << c.hdrWhite << "\n\n"
      << "; The font is one of Windows: Palatino Linotype, Constantia, Sitka Text...\n[text]\nhd_text=" << c.hdText << "\ntext_font=" << c.textFont << "\ntext_size=" << c.textSize << "\n\n"
      << "[game]\nfast_speed=" << c.fastSpeed << "\nfast_key=" << kFastKeys[!c.fastHold] << "\nsmooth_motion=" << c.smooth << "\nautosave=" << c.autosave << "\n\n"
      << "[sound]\nmusic_volume=" << c.musicVolume << "\neffects_volume=" << c.effectsVolume << "\nsound_behind_windows=" << c.soundBehind << "\n\n"
      << "[old_tv]\ncrt=" << kCrts[static_cast<int>(c.crt)] << "\ncrt_scanlines=" << c.scanlines << "\ncrt_mask=" << c.mask
      << "\ncrt_bloom=" << c.bloom << "\ncrt_sharpness=" << c.sharpness << "\ncrt_curvature=" << c.curvature
      << "\ncrt_brightness=" << c.brightness << "\n\n[color]\ncolor_correction=" << c.color << "\ncolor_brightness=" << c.light
      << "\ncolor_contrast=" << c.contrast << "\ncolor_saturation=" << c.saturation << "\ncolor_gamma=" << c.gamma
      << "\ncolor_temperature=" << c.warmth << "\n\n[gamepad]\nstick_deadzone=" << c.stickDeadzone << "\npointer_speed=" << c.pointerSpeed
      << "\n\n; The folder with the files of the DVD, inside the folder of the game or anywhere else. Empty: DISC\n[disc]\ndisc_folder=" << c.discFolder << "\n";
    mod_common::write_controls_ini_section(o, c.controls, kActions, kActionCount);
    return o.str();
}

Config load_config(const std::wstring& path) {
    std::ifstream in(std::filesystem::path(path), std::ios::binary);
    return parse_config({std::istreambuf_iterator<char>(in), {}});
}

bool replace_file(const std::wstring& path, const void* data, size_t size) {
    const std::wstring temp = path + L".tmp";
    const HANDLE f = CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (f == INVALID_HANDLE_VALUE) return false;
    DWORD done = 0;
    const bool written = WriteFile(f, data, static_cast<DWORD>(size), &done, nullptr) && done == size && FlushFileBuffers(f);
    CloseHandle(f);
    if (written && MoveFileExW(temp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;
    DeleteFileW(temp.c_str());
    return false;
}

bool save_config(const std::wstring& path, const Config& cfg) {
    const std::string text = config_text(cfg);
    return replace_file(path, text.data(), text.size());
}

} // namespace mod
