#pragma once

#include <windows.h>

#include <algorithm>
#include <cctype>
#include <string>

namespace mod_common {

inline std::string trim_ascii(std::string s) {
    auto is_sp = [](unsigned char c) { return std::isspace(c) != 0; };
    s.erase(s.begin(), std::find_if_not(s.begin(), s.end(), is_sp));
    s.erase(std::find_if_not(s.rbegin(), s.rend(), is_sp).base(), s.end());
    return s;
}

inline std::string lower_ascii(std::string s) {
    for (char& c : s) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return s;
}

} // namespace mod_common
