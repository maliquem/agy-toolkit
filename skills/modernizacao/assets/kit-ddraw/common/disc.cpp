#include "disc.h"

#include <cctype>
#include <cstring>

namespace mod::disc {
namespace {

char g_letter = 0;
std::wstring g_folder;
std::string g_label;

bool ours(const char* path) { return g_letter && path && path[0] && path[1] == ':' && std::toupper(static_cast<unsigned char>(path[0])) == g_letter; }

} // namespace

void mount(const std::wstring& folder, const char* label, const std::wstring& file) {
    if (GetFileAttributesW((folder + L"\\" + file).c_str()) == INVALID_FILE_ATTRIBUTES) return;
    const DWORD used = GetLogicalDrives();
    for (char c = 'Z'; c > 'C'; --c) {
        if (used & (1u << (c - 'A'))) continue;
        g_letter = c;
        g_folder = folder;
        g_label = label;
        return;
    }
}

char letter() { return g_letter; }

std::wstring real_path(const char* path) {
    const char* rest = path;
    if (ours(path)) for (rest += 2; *rest == '\\' || *rest == '/';) ++rest;
    const int n = MultiByteToWideChar(CP_ACP, 0, rest, -1, nullptr, 0);
    std::wstring out(static_cast<size_t>(n > 0 ? n - 1 : 0), L'\0');
    MultiByteToWideChar(CP_ACP, 0, rest, -1, out.data(), n);
    return ours(path) ? g_folder + L"\\" + out : out;
}

UINT WINAPI DriveType(LPCSTR root) {
    if (ours(root)) return DRIVE_CDROM;
    const UINT type = GetDriveTypeA(root);
    return g_letter && type == DRIVE_CDROM ? DRIVE_NO_ROOT_DIR : type; // the search must not stop at an empty drive, or spin it up
}

BOOL WINAPI VolumeInformation(LPCSTR root, LPSTR name, DWORD nameSize, LPDWORD serial, LPDWORD longest, LPDWORD flags, LPSTR system, DWORD systemSize) {
    if (!ours(root)) return GetVolumeInformationA(root, name, nameSize, serial, longest, flags, system, systemSize);
    if (name && nameSize) lstrcpynA(name, g_label.c_str(), static_cast<int>(nameSize));
    if (serial) *serial = 0;
    if (longest) *longest = 110;
    if (flags) *flags = 0;
    if (system && systemSize) lstrcpynA(system, "CDFS", static_cast<int>(systemSize));
    return TRUE;
}

HANDLE WINAPI OpenFile(LPCSTR path, DWORD access, DWORD share, LPSECURITY_ATTRIBUTES sa, DWORD how, DWORD flags, HANDLE model) {
    if (!ours(path)) return CreateFileA(path, access, share, sa, how, flags, model);
    if ((access & GENERIC_WRITE) || (how != OPEN_EXISTING && how != OPEN_ALWAYS)) { // the disc is read-only
        SetLastError(ERROR_WRITE_PROTECT);
        return INVALID_HANDLE_VALUE;
    }
    return CreateFileW(real_path(path).c_str(), access, share | FILE_SHARE_READ, sa, OPEN_EXISTING, flags, model);
}

HANDLE WINAPI FindFirst(LPCSTR path, LPWIN32_FIND_DATAA out) {
    if (!ours(path)) return FindFirstFileA(path, out);
    WIN32_FIND_DATAW w{};
    const HANDLE h = FindFirstFileW(real_path(path).c_str(), &w);
    if (h == INVALID_HANDLE_VALUE) return h;
    std::memcpy(out, &w, offsetof(WIN32_FIND_DATAW, cFileName));
    WideCharToMultiByte(CP_ACP, 0, w.cFileName, -1, out->cFileName, sizeof(out->cFileName), nullptr, nullptr);
    out->cAlternateFileName[0] = 0;
    return h;
}

DWORD WINAPI Attributes(LPCSTR path) { return ours(path) ? GetFileAttributesW(real_path(path).c_str()) : GetFileAttributesA(path); }

} // namespace mod::disc
