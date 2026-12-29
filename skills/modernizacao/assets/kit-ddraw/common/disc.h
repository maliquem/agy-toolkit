// The disc of the game without a drive: a folder with its files answers as a CD-ROM on a letter nobody uses. The check of the
// game stays as it is and reads the real files.
#pragma once

#include <windows.h>

#include <string>

namespace mod::disc {

// Does nothing if the file is not in the folder: a real disc in a real drive keeps working.
void mount(const std::wstring& folder, const char* label, const std::wstring& file);
char letter();                                  // 0: no folder
std::wstring real_path(const char* path);       // of a path of the game, where the file really is

UINT WINAPI DriveType(LPCSTR root);
BOOL WINAPI VolumeInformation(LPCSTR root, LPSTR name, DWORD nameSize, LPDWORD serial, LPDWORD longest, LPDWORD flags, LPSTR system, DWORD systemSize);
HANDLE WINAPI OpenFile(LPCSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES sa, DWORD how, DWORD flags, HANDLE model);
HANDLE WINAPI FindFirst(LPCSTR path, LPWIN32_FIND_DATAA out);
DWORD WINAPI Attributes(LPCSTR path);

} // namespace mod::disc
