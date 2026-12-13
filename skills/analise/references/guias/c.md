# Guia de Revisão — C

Ler junto a `AVISOS.md` quando o diff/área incluir `.c` ou `.h`.

## Memória e tempo de vida
- Toda alocação (`malloc`/`calloc`/`realloc`/`strdup`) deve checar retorno `NULL` e ter caminho de `free` em **todos** os retornos de erro.
- `p = realloc(p, n)` vaza `p` original se falhar: atribuir a temporário antes.
- Verificar UAF (use-after-free), double-free, ponteiro para variável local retornada da stack e vazamento de `FILE*`/handles em saída antecipada.

## Buffers e strings
- Proibido `gets`, `strcpy`, `strcat`, `sprintf`, `scanf("%s")`; em `strncpy`/`snprintf` conferir terminação NUL e truncamento silencioso (retorno `>= size` ou `< 0`).
- Checar limites de leitura/escrita em arrays e buffers binários (especialmente `offset + len` podendo dar overflow antes da comparação: usar `len <= cap && offset <= cap - len`).
- Format string nunca pode vir de dado externo (`printf(msg)` → `printf("%s", msg)`).

## Undefined Behavior e inteiros
- Overflow de inteiro com sinal (`int`, `int32_t`) é UB em C; shifts negativos ou `>= largura do tipo` são UB (promover para `uint32_t`/`uint64_t` antes de deslocar).
- Mistura `signed`/`unsigned` em comparações e promoções implícitas (`char` pode ser signed: passar `(unsigned char)` para `ctype.h` como `isspace`/`tolower`).
- Strict aliasing e alinhamento: não fazer cast de `uint8_t*` direto para `uint32_t*`/`struct*` em buffer arbitrário; usar `memcpy`.
- Variáveis não inicializadas (incluindo padding de structs usadas em `memcmp` ou escritas em disco/rede).

## Concorrência e macros
- Macros com argumentos repetidos (`MAX(a++, b)`) ou sem parênteses externos/nos parâmetros causam bugs sutis; preferir `static inline`.
- Estado global mutável sem sincronização em código multithread; `volatile` não provê atomicidade nem barreira de memória (usar `_Atomic`/mutex).
- Checar retorno de `fread`/`fwrite`/`fseek`/`fclose` e I/O parcial.
