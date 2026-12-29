#include "sound.h"

#include "iat_hook.h"
#include "runtime_util.h"

#include <mmsystem.h>
#include <dsound.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <map>
#include <mutex>
#include <string>

namespace mod::sound {
namespace {

struct Buffer { bool music; LONG asked; };               // asked: by the game
std::mutex g_lock;
std::map<IDirectSoundBuffer*, Buffer> g_buffers;
HMIDIOUT g_midi = nullptr;
std::array<BYTE, 16> g_channels = [] { std::array<BYTE, 16> all; all.fill(100); return all; }(); // the volumes the song asked
float g_music = 1, g_effects = 1;
bool g_behind = false, g_front = true;
IsMusic g_isMusic = nullptr;

HRESULT(WINAPI* g_create)(IDirectSound*, const DSBUFFERDESC*, IDirectSoundBuffer**, IUnknown*) = nullptr;
HRESULT(WINAPI* g_duplicate)(IDirectSound*, IDirectSoundBuffer*, IDirectSoundBuffer**) = nullptr;
ULONG(WINAPI* g_release)(IDirectSoundBuffer*) = nullptr;
HRESULT(WINAPI* g_getVolume)(IDirectSoundBuffer*, LONG*) = nullptr;
HRESULT(WINAPI* g_setVolume)(IDirectSoundBuffer*, LONG) = nullptr;

template <typename F> F system_function(const wchar_t* dll, const char* name) { // by its full path: beside the game there may be another winmm.dll, this one
    wchar_t dir[MAX_PATH] = {};
    GetSystemDirectoryW(dir, MAX_PATH);
    return reinterpret_cast<F>(reinterpret_cast<void*>(GetProcAddress(LoadLibraryW((std::wstring(dir) + L"\\" + dll).c_str()), name)));
}

bool audible() { return g_front || g_behind; }
LONG heard(const Buffer& b) { return audible() ? std::max<LONG>(DSBVOLUME_MIN, b.asked + gain(b.music ? g_music : g_effects)) : DSBVOLUME_MIN; }

decltype(&midiOutOpen) g_midiOpen = nullptr;
decltype(&midiOutClose) g_midiClose = nullptr;
decltype(&midiOutLongMsg) g_midiLong = nullptr;

// By channel: midiOutSetVolume either fails or turns down the whole game, effects too, and Windows remembers it.
BYTE channel_volume(size_t channel) {
    return static_cast<BYTE>(audible() ? std::lround(g_channels[channel] * std::sqrt(g_music)) : 0); // the synthesizer squares it
}

void apply_midi() {
    static const auto send = system_function<decltype(&midiOutShortMsg)>(L"winmm.dll", "midiOutShortMsg");
    for (DWORD c = 0; g_midi && send && c < g_channels.size(); ++c) send(g_midi, 0xB0 | c | 7 << 8 | channel_volume(c) << 16);
}

MMRESULT WINAPI MidiOpen(LPHMIDIOUT out, UINT device, DWORD_PTR callback, DWORD_PTR data, DWORD flags) {
    const MMRESULT r = g_midiOpen(out, device, callback, data, flags);
    RuntimeLogger::instance().logf("Sound: MIDI music -> %u", r);
    const std::lock_guard lock(g_lock);
    if (r == MMSYSERR_NOERROR) g_midi = *out;
    return r;
}

MMRESULT WINAPI MidiClose(HMIDIOUT midi) {
    const std::lock_guard lock(g_lock);
    if (midi == g_midi) g_midi = nullptr;
    return g_midiClose(midi);
}

MMRESULT WINAPI MidiLong(HMIDIOUT midi, LPMIDIHDR header, UINT size) { // Windows puts the notes together in these
    scale_midi(reinterpret_cast<BYTE*>(header->lpData), header->dwBufferLength);
    return g_midiLong(midi, header, size);
}

void apply() {
    for (const auto& [b, is] : g_buffers) g_setVolume(b, heard(is));
    apply_midi();
}

ULONG WINAPI Release(IDirectSoundBuffer* b) {
    const std::lock_guard lock(g_lock);
    const ULONG left = g_release(b);
    if (!left) g_buffers.erase(b);
    return left;
}

HRESULT WINAPI GetVolume(IDirectSoundBuffer* b, LONG* v) {
    const std::lock_guard lock(g_lock);
    const auto it = g_buffers.find(b);
    if (it == g_buffers.end() || !v) return g_getVolume(b, v);
    *v = it->second.asked;
    return DS_OK;
}

HRESULT WINAPI SetVolume(IDirectSoundBuffer* b, LONG v) {
    const std::lock_guard lock(g_lock);
    const auto it = g_buffers.find(b);
    if (it == g_buffers.end() || v < DSBVOLUME_MIN || v > DSBVOLUME_MAX) return g_setVolume(b, v);
    it->second.asked = v;
    return g_setVolume(b, heard(it->second));
}

// The table of functions of an object is one for all of its kind: a second kind, never seen, would be left alone.
template <typename F> bool answer(void* object, size_t index, F& real, F ours) {
    void*& slot = (*static_cast<void***>(object))[index];
    if (slot == reinterpret_cast<void*>(ours)) return true;
    DWORD old = 0;
    if (real || !VirtualProtect(&slot, sizeof(slot), PAGE_READWRITE, &old)) return false;
    real = reinterpret_cast<F>(slot);
    slot = reinterpret_cast<void*>(ours);
    VirtualProtect(&slot, sizeof(slot), old, &old);
    return true;
}

void add(IDirectSoundBuffer* b, const Buffer& is) {
    if (!answer(b, 2, g_release, &Release) || !answer(b, 6, g_getVolume, &GetVolume) || !answer(b, 15, g_setVolume, &SetVolume)) return;
    g_buffers[b] = is;
    g_setVolume(b, heard(is));
}

HRESULT WINAPI CreateSoundBuffer(IDirectSound* ds, const DSBUFFERDESC* asked, IDirectSoundBuffer** out, IUnknown* outer) {
    if (!asked || asked->dwFlags & DSBCAPS_PRIMARYBUFFER) return g_create(ds, asked, out, outer);
    DSBUFFERDESC d{};
    std::memcpy(&d, asked, std::min<size_t>(asked->dwSize, sizeof(d)));
    d.dwFlags |= DSBCAPS_CTRLVOLUME | DSBCAPS_GLOBALFOCUS; // without the second, Windows itself silences it behind other windows
    const HRESULT r = g_create(ds, &d, out, outer);
    if (FAILED(r)) return r;
    const bool music = g_isMusic(asked->dwFlags, asked->dwBufferBytes);
    if (music) RuntimeLogger::instance().logf("Sound: music, %lu bytes, flags 0x%lX", asked->dwBufferBytes, asked->dwFlags);
    const std::lock_guard lock(g_lock);
    add(*out, {music, DSBVOLUME_MAX});
    return r;
}

HRESULT WINAPI DuplicateSoundBuffer(IDirectSound* ds, IDirectSoundBuffer* from, IDirectSoundBuffer** out) {
    const HRESULT r = g_duplicate(ds, from, out);
    const std::lock_guard lock(g_lock);
    if (const auto it = g_buffers.find(from); SUCCEEDED(r) && it != g_buffers.end()) add(*out, Buffer(it->second));
    return r;
}

} // namespace

LONG gain(float volume) { return volume <= 0 ? DSBVOLUME_MIN : std::max<LONG>(DSBVOLUME_MIN, std::lround(2000 * std::log10(std::min(volume, 1.0f)))); }

HRESULT create(GUID* device, IDirectSound** out, IUnknown* outer, IsMusic is_music) {
    static const auto real = system_function<decltype(&DirectSoundCreate)>(L"dsound.dll", "DirectSoundCreate");
    if (!real) return DSERR_NODRIVER;
    const HRESULT r = real(device, out, outer);
    if (FAILED(r) || !is_music) return r;
    const std::lock_guard lock(g_lock);
    g_isMusic = is_music;
    answer(*out, 3, g_create, &CreateSoundBuffer);
    answer(*out, 5, g_duplicate, &DuplicateSoundBuffer);
    return r;
}

void watch_midi() {
    static const bool once = [] {
        wchar_t dir[MAX_PATH] = {};
        GetSystemDirectoryW(dir, MAX_PATH);
        const HMODULE player = LoadLibraryW((std::wstring(dir) + L"\\mciseq.dll").c_str());
        const auto import = [&](const char* name, auto& real, auto ours) { return patch_module_iat(player, "WINMM.dll", name, reinterpret_cast<void*>(ours), reinterpret_cast<void**>(&real)); };
        return import("midiOutLongMsg", g_midiLong, &MidiLong) && import("midiOutClose", g_midiClose, &MidiClose) && import("midiOutOpen", g_midiOpen, &MidiOpen);
    }();
    if (!once) RuntimeLogger::instance().logf("Sound: the volume of MIDI music stays as it is");
}

void scale_midi(BYTE* bytes, size_t n) {
    static BYTE status = 0, first = 0;                   // a message may leave out the status, when it is the one of the last, and go on in the next block
    static bool second = false;
    const std::lock_guard lock(g_lock);
    for (BYTE* b = bytes; b != bytes + n; ++b) {
        if (*b >= 0xF8) continue;                        // the clock, which comes between any two bytes
        if (*b >= 0x80) {
            status = *b;
            second = false;
        } else if ((status & 0xF0) == 0xB0) {
            if (second && first == 7) {
                g_channels[status & 0xF] = *b;
                *b = channel_volume(status & 0xF);
            }
            first = *b;
            second = !second;
        }
    }
}

void set(float music, float effects, bool behind) {
    const std::lock_guard lock(g_lock);
    g_music = music;
    g_effects = effects;
    g_behind = behind;
    apply();
}

void set_front(bool front) {
    const std::lock_guard lock(g_lock);
    g_front = front;
    apply();
}

} // namespace mod::sound
