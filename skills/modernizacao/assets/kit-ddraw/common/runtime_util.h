#pragma once

#include "code_patch.h"

#include <windows.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdarg>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <fstream>
#include <iterator>
#include <mutex>
#include <string>

namespace mod {

inline std::wstring utf8_to_wstring(const std::string& utf8) {
    if (utf8.empty()) return {};
    const int needed = MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), static_cast<int>(utf8.size()), nullptr, 0);
    if (needed <= 0) {
        return std::wstring(utf8.begin(), utf8.end());
    }
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, utf8.c_str(), static_cast<int>(utf8.size()), out.data(), needed);
    return out;
}

inline std::string wide_to_utf8(const std::wstring& ws) {
    if (ws.empty()) return {};
    const int needed = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), static_cast<int>(ws.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), static_cast<int>(ws.size()), out.data(), needed, nullptr, nullptr);
    return out;
}

// For what only takes the letters of the code page of Windows. A path with others gives its short name; empty: it has none.
inline std::string ansi_path(const std::wstring& path) {
    wchar_t brief[MAX_PATH] = {};
    GetShortPathNameW(path.c_str(), brief, MAX_PATH);
    for (const std::wstring& p : {path, std::wstring(brief)}) {
        char out[MAX_PATH] = {};
        wchar_t back[MAX_PATH] = {};
        WideCharToMultiByte(CP_ACP, 0, p.c_str(), -1, out, MAX_PATH - 1, nullptr, nullptr);
        MultiByteToWideChar(CP_ACP, 0, out, -1, back, MAX_PATH - 1);
        if (p == back) return out;
    }
    return {};
}

// The clock of the game, in milliseconds. It may run faster for a while, and never goes back.
struct GameClock {
    uint32_t last, shown = last;
    uint32_t at(uint32_t now, uint32_t times) {
        shown += (now - last) * times;
        last = now;
        return shown;
    }
};

constexpr std::array<uint32_t, 256> make_crc32_table() {
    std::array<uint32_t, 256> table{};
    for (uint32_t i = 0; i < 256u; ++i) {
        uint32_t c = i;
        for (int k = 0; k < 8; ++k) {
            c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
        }
        table[i] = c;
    }
    return table;
}

inline uint32_t crc32_bytes(const uint8_t* data, size_t len) {
    static constexpr std::array<uint32_t, 256> kTable = make_crc32_table();
    uint32_t c = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; ++i) {
        c = kTable[(c ^ data[i]) & 0xFFu] ^ (c >> 8);
    }
    return c ^ 0xFFFFFFFFu;
}

inline std::atomic<bool> g_gameQuitting{false}; // see closing() in host.h

class RuntimeLogger {
public:
    static RuntimeLogger& instance() {
        static auto* inst = new RuntimeLogger();
        return *inst;
    }

    bool set_log_path(const std::wstring& path) { // false: it cannot be written there
        std::lock_guard<std::mutex> lk(m_mutex);
        m_path = path;
        const size_t copyLen = std::min(path.size(), std::size(s_crashLogPath) - 1u);
        std::wmemcpy(s_crashLogPath, path.data(), copyLen);
        s_crashLogPath[copyLen] = L'\0';
        if (m_path.empty()) return false;
        if (MoveFileExW(path.c_str(), (path + L".old").c_str(), MOVEFILE_REPLACE_EXISTING)) keep_crash(path); // what went wrong last time
        return std::ofstream(m_path.c_str(), std::ios::binary | std::ios::trunc).good();
    }

    void logf(const char* fmt, ...) {
        char buf[1024];
        va_list ap;
        va_start(ap, fmt);
        std::vsnprintf(buf, sizeof(buf), fmt, ap);
        va_end(ap);

        std::lock_guard<std::mutex> lk(m_mutex);
        if (m_path.empty()) return;
        std::ofstream ofs(m_path.c_str(), std::ios::binary | std::ios::app);
        if (ofs) {
            ofs << "[mod] " << buf << "\n";
        }
    }

    const std::wstring& log_path() const { return m_path; }

    void install_crash_logger() {
        static std::atomic<bool> s_installed{false};
        if (s_installed.exchange(true, std::memory_order_acq_rel)) return;
        s_prevFilter = SetUnhandledExceptionFilter(&unhandled_filter);
    }

    static void write_crash_record(const wchar_t* path, EXCEPTION_POINTERS* ep) {
        if (!path || path[0] == L'\0' || !ep || !ep->ExceptionRecord) return;
        HANDLE h = CreateFileW(
            path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
            nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE) return;
        char line[512] = {};
        void* faultAddr = ep->ExceptionRecord->ExceptionAddress;
        HMODULE mod = nullptr;
        char modName[64] = "unknown";
        DWORD rva = 0;
        if (GetModuleHandleExA(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                reinterpret_cast<LPCSTR>(faultAddr), &mod) && mod) {
            rva = static_cast<DWORD>(
                reinterpret_cast<uintptr_t>(faultAddr) - reinterpret_cast<uintptr_t>(mod));
            char fullMod[MAX_PATH] = {};
            const DWORD mlen = GetModuleFileNameA(mod, fullMod, static_cast<DWORD>(std::size(fullMod)));
            if (mlen > 0 && mlen < static_cast<DWORD>(std::size(fullMod))) {
                const char* base = fullMod;
                for (const char* p = fullMod; *p; ++p) {
                    if (*p == '\\' || *p == '/') base = p + 1;
                }
                std::snprintf(modName, sizeof(modName), "%s", base);
            }
        }
        const CONTEXT* c = ep->ContextRecord;
        const int len = std::snprintf(
            line, sizeof(line),
            "[mod] UNHANDLED EXCEPTION code=0x%08lX addr=%p mod=%s+0x%08lX "
            "EAX=%08lX EBX=%08lX ECX=%08lX EDX=%08lX ESI=%08lX EDI=%08lX EBP=%08lX ESP=%08lX EIP=%08lX\r\n",
            static_cast<unsigned long>(ep->ExceptionRecord->ExceptionCode), faultAddr, modName,
            static_cast<unsigned long>(rva),
            c ? static_cast<unsigned long>(c->Eax) : 0ul,
            c ? static_cast<unsigned long>(c->Ebx) : 0ul,
            c ? static_cast<unsigned long>(c->Ecx) : 0ul,
            c ? static_cast<unsigned long>(c->Edx) : 0ul,
            c ? static_cast<unsigned long>(c->Esi) : 0ul,
            c ? static_cast<unsigned long>(c->Edi) : 0ul,
            c ? static_cast<unsigned long>(c->Ebp) : 0ul,
            c ? static_cast<unsigned long>(c->Esp) : 0ul,
            c ? static_cast<unsigned long>(c->Eip) : 0ul);
        if (len > 0) {
            DWORD written = 0;
            WriteFile(h, line, static_cast<DWORD>(std::min<int>(len, static_cast<int>(sizeof(line) - 1))), &written, nullptr);
            write_stack(h, c ? reinterpret_cast<const uint32_t*>(c->Esp) : nullptr, reinterpret_cast<const uint32_t*>(reinterpret_cast<const NT_TIB*>(NtCurrentTeb())->StackBase));
            FlushFileBuffers(h);
        }
        CloseHandle(h);
    }

    // Words on the stack that point into the game's code, as disassembler addresses: who called.
    static void write_stack(HANDLE h, const uint32_t* sp, const uint32_t* top) {
        const uint8_t* code = reinterpret_cast<const uint8_t*>(g_code);
        const uint32_t codeSize = code ? reinterpret_cast<const IMAGE_NT_HEADERS32*>(code + reinterpret_cast<const IMAGE_DOS_HEADER*>(code)->e_lfanew)->OptionalHeader.SizeOfCode : 0;
        for (int found = 0; sp && sp < top && found < 24; ++sp) {
            const uint32_t v = *sp - static_cast<uint32_t>(reinterpret_cast<uintptr_t>(code));
            if (v < 0x1000 || v > 0x1000 + codeSize) continue;
            char line[40];
            DWORD written = 0;
            const int len = std::snprintf(line, sizeof(line), "[mod]   stack %06lX\r\n", static_cast<unsigned long>(v + g_codeBase));
            WriteFile(h, line, static_cast<DWORD>(len), &written, nullptr);
            ++found;
        }
    }

    // Call it for every picture of the game, in the game's thread: ten seconds without one leaves a record of where it is.
    void alive() {
        static std::atomic<ULONGLONG> last{0};
        static HANDLE thread = nullptr;
        static const uint32_t* top = nullptr;
        last = GetTickCount64();
        if (thread || !DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), GetCurrentProcess(), &thread, 0, FALSE, DUPLICATE_SAME_ACCESS)) return;
        top = reinterpret_cast<const uint32_t*>(reinterpret_cast<const NT_TIB*>(NtCurrentTeb())->StackBase);
        struct Watcher { static DWORD WINAPI run(void*) {
            for (ULONGLONG told = 0;; Sleep(1000)) {
                const ULONGLONG at = last;
                if (at == told || GetTickCount64() - at < 10000) continue;
                told = at;
                const HANDLE h = CreateFileW(s_crashLogPath, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
                CONTEXT c{};
                c.ContextFlags = CONTEXT_CONTROL;
                if (h == INVALID_HANDLE_VALUE || SuspendThread(thread) == static_cast<DWORD>(-1)) continue;
                // nothing here may ask for memory: the thread that stopped can be holding the heap
                if (GetThreadContext(thread, &c)) {
                    char line[80];
                    DWORD written = 0;
                    const int len = std::snprintf(line, sizeof(line), "[mod] No picture for 10 s. EIP=%08lX\r\n", static_cast<unsigned long>(c.Eip));
                    WriteFile(h, line, static_cast<DWORD>(len), &written, nullptr);
                    write_stack(h, reinterpret_cast<const uint32_t*>(c.Esp), top);
                }
                ResumeThread(thread);
                CloseHandle(h);
            }
        } };
        const HANDLE watcher = CreateThread(nullptr, 0, &Watcher::run, nullptr, 0, nullptr);
        if (watcher) CloseHandle(watcher);
    }

    // What the player reads when the game stops by itself, besides the record in the file.
    void set_crash_message(const std::wstring& text) { std::wmemcpy(s_crashText, text.c_str(), std::min(text.size(), std::size(s_crashText) - 1u)); }

private:
    static inline LPTOP_LEVEL_EXCEPTION_FILTER s_prevFilter = nullptr;
    static inline wchar_t s_crashLogPath[1024] = {};
    static inline wchar_t s_crashText[512] = {};

    // The record lasts two runs: one that ended in a crash is kept.
    static void keep_crash(const std::wstring& path) {
        std::ifstream in((path + L".old").c_str(), std::ios::binary);
        const std::string text{std::istreambuf_iterator<char>(in), {}};
        if (text.find("UNHANDLED EXCEPTION") == std::string::npos) return;
        std::ofstream((path.substr(0, path.find_last_of(L'\\') + 1) + L"mod_crash.log").c_str(), std::ios::binary | std::ios::app) << text << "\n";
    }

    static LONG WINAPI unhandled_filter(EXCEPTION_POINTERS* ep) {
        if (g_gameQuitting.load()) TerminateProcess(GetCurrentProcess(), 0); // old games crash freeing things after their window closes
        write_crash_record(s_crashLogPath, ep);
        if (s_crashText[0]) MessageBoxW(nullptr, s_crashText, nullptr, MB_ICONERROR | MB_TASKMODAL | MB_SETFOREGROUND);
        return s_prevFilter ? s_prevFilter(ep) : EXCEPTION_CONTINUE_SEARCH;
    }

    std::mutex m_mutex;
    std::wstring m_path;
};

} // namespace mod
