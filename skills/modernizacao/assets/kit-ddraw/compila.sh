#!/bin/sh
# Compila a DLL de um jogo e roda o autoteste. Uso: sh compila.sh PASTA_DO_JOGO  (a que tem o CMakeLists.txt; sem nada: modelo)
# Precisa de cmake, ninja e um compilador de 32 bits: i686-w64-mingw32-g++ (llvm-mingw ou MinGW-w64) no PATH ou em MOD_CXX.
set -e
cd "$(dirname "$0")/${1:-modelo}"
CXX=${MOD_CXX:-$(command -v i686-w64-mingw32-g++ || true)}
[ -n "$CXX" ] || { echo "Falta um compilador de 32 bits (i686-w64-mingw32-g++). Ver references/ferramentas.md"; exit 1; }
[ "$(pwd | wc -c)" -lt 160 ] || { echo "O caminho desta pasta é comprido demais para o compilador (limite de 260 letras do Windows). Copie o projeto para um lugar curto, como C:/Projetos/Jogo"; exit 1; }
[ -f build/build.ninja ] || cmake -G Ninja -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_COMPILER="$(cygpath -m "$CXX" 2>/dev/null || echo "$CXX")"
cmake --build build -j 2
[ -n "$SEM_TESTE" ] || build/self_test.exe
