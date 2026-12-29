#pragma once
// Changing the code of the game in memory. Every change checks the bytes it expects first.
#include <windows.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <initializer_list>

namespace mod {

// The module that holds the game's code, and the base a disassembler shows for it. Set once, before any patch.
inline HMODULE g_code = nullptr;
inline uint32_t g_codeBase = 0;

// Windows may load the module anywhere; addresses in the source are the ones a disassembler shows.
inline uint8_t* at(uint32_t addr) { return reinterpret_cast<uint8_t*>(g_code) + (addr - g_codeBase); }

template <typename T> T& var(uint32_t addr) { return *reinterpret_cast<T*>(at(addr)); }
template <typename F> F fn(uint32_t addr) { return reinterpret_cast<F>(at(addr)); }

inline bool has_bytes(uint32_t addr, std::initializer_list<uint8_t> expected) { return std::equal(expected.begin(), expected.end(), at(addr)); }

inline bool patch_bytes(uint32_t addr, std::initializer_list<uint8_t> expected, std::initializer_list<uint8_t> bytes) {
    uint8_t* p = at(addr);
    DWORD old = 0;
    if (!has_bytes(addr, expected) || !VirtualProtect(p, bytes.size(), PAGE_EXECUTE_READWRITE, &old)) return false;
    std::copy(bytes.begin(), bytes.end(), p);
    VirtualProtect(p, bytes.size(), old, &old);
    FlushInstructionCache(GetCurrentProcess(), p, bytes.size());
    return true;
}

inline bool write_branch(uint32_t addr, uint8_t opcode, const void* target) {
    uint8_t* p = at(addr);
    DWORD old = 0;
    if (!VirtualProtect(p, 5, PAGE_EXECUTE_READWRITE, &old)) return false;
    const int32_t rel = static_cast<int32_t>(static_cast<const uint8_t*>(target) - (p + 5));
    p[0] = opcode;
    std::memcpy(p + 1, &rel, 4);
    VirtualProtect(p, 5, old, &old);
    FlushInstructionCache(GetCurrentProcess(), p, 5);
    return true;
}

template <typename F> bool patch_jump(uint32_t addr, std::initializer_list<uint8_t> expected, F* target) {
    return has_bytes(addr, expected) && write_branch(addr, 0xE9, reinterpret_cast<void*>(target));
}

inline bool is_call(uint32_t addr, uint32_t callee) {
    int32_t rel = 0;
    std::memcpy(&rel, at(addr + 1), 4);
    return *at(addr) == 0xE8 && addr + 5 + static_cast<uint32_t>(rel) == callee;
}

// callee: the function the game calls there today. Only that call is changed.
template <typename F> bool patch_call(uint32_t addr, uint32_t callee, F* target) { return is_call(addr, callee) && write_branch(addr, 0xE8, reinterpret_cast<void*>(target)); }

} // namespace mod
