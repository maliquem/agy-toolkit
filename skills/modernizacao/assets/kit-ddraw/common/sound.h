#pragma once

#include <windows.h>

struct IDirectSound;
struct IUnknown;

// The volumes the player chose for the music and for the effects, over the ones of the game, and silence while another window is in front.
// Works on the DirectSound buffers of the game and on the notes of its MIDI music; the volume of Windows is left alone.
namespace mod::sound {

using IsMusic = bool (*)(DWORD flags, DWORD bytes);      // of a buffer the game makes (DSBCAPS_*, size): music, or an effect

HRESULT create(GUID* device, IDirectSound** out, IUnknown* outer, IsMusic is_music); // in the place of DirectSoundCreate
void watch_midi();                                       // music that Windows plays from a file (MCI): call before it is opened
void scale_midi(BYTE* bytes, size_t n);                  // messages on their way to the synthesizer: puts the volume of the player in them
void set(float music, float effects, bool behind);       // 0 to 1; behind: also heard with another window in front
void set_front(bool front);
LONG gain(float volume);                                 // in hundredths of a decibel, as DirectSound takes them

} // namespace mod::sound
