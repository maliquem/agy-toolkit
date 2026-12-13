# Guia de Revisão — C++

Ler junto a `AVISOS.md` e `c.md` (quando houver interop/buffers C) se o diff/área incluir `.cpp`, `.hpp`, `.cc`, `.cxx` ou `.hh`.

## Tempo de vida, RAII e ownership
- Referências/ponteiros pendentes: `std::string_view`, `std::span`, iteradores e ponteiros para elementos de `std::vector`/`std::unordered_map` invalidam em realocação/inserção.
- Lambdas capturando `[&]` que escapam do escopo atual (callbacks, threads, filas assíncronas, Vulkan/SDL hooks).
- Rule of 0 / 3 / 5: classe que gerencia recurso bruto (handle, buffer, VkDeviceMemory, ponteiro) precisa desabilitar ou implementar cópia/movimento corretamente.
- Destrutores e `noexcept`: destrutor nunca pode lançar exceção; código em `noexcept` que pode lançar chama `std::terminate`.

## Undefined Behavior, inteiros e memória
- Overflow de inteiro com sinal, shifts negativos ou `>= largura`, dereferência de `std::optional` vazio (`*opt`) ou ponteiro nulo.
- Narrowing e conversão implícita `signed`/`unsigned` (ex.: `size_t` subtraindo abaixo de 0 em loops `i < vec.size() - 1` quando vazio).
- Strict aliasing / type punning: usar `std::bit_cast` ou `std::memcpy`, não `reinterpret_cast` entre tipos incompatíveis.
- Variáveis membro não inicializadas em construtores ou structs de configuração/estado.

## Concorrência, GPU/Vulkan e hot paths
- Data races em estado compartilhado entre threads (EE/VU/GS/SPU2/áudio/UI): toda leitura/escrita concorrente exige mutex ou `std::atomic` com ordenação correta (`acquire`/`release`, não `relaxed` para publicar dados).
- Ordem fixa de locks quando múltiplos mutexes são adquiridos; evitar chamar callbacks ou I/O segurando mutex.
- Vulkan / GPU: conferir sincronização (barreiras de layout/estágio, semáforos/fences), lifetime de descriptors/buffers em voo (frames-in-flight) e vazamento de handles em erro ou resize de swapchain.
- Hot paths (render, recompilador, mixer): evitar cópias desnecessárias de containers (`const&`), alocações por frame (`std::vector`/`std::string` temporários) e `std::endl` (flush forçado).

## Headers e API
- `#pragma once` / include guards presentes; sem `using namespace std;` em headers; sem definições não-`inline` em headers (violação de ODR).
- Checar `[[nodiscard]]` / códigos de erro ignorados em APIs de sistema/Vulkan/SDL.
