# Guia de Revisão — Rust

Ler junto a `AVISOS.md` quando o diff/área incluir `.rs` ou `Cargo.toml`.

## `unsafe` e FFI
- Todo bloco `unsafe` precisa de invariante verificável (alinhamento, validade de ponteiro, lifetime, aliasing exclusivo de `&mut`, UTF-8 válido).
- Proibido criar `&mut T` simultâneo a outra referência para o mesmo endereço (UB imediato sob Stacked/Tree Borrows).
- Ponteiros vindos de FFI/buffers binários: checar null, alinhamento (`read_unaligned` quando não garantido) e tamanho antes de `slice::from_raw_parts`.
- `transmute` só quando layout (`#[repr(C)]`/`#[repr(transparent)]`), tamanho e todos os padrões de bits forem válidos; preferir `from_le_bytes`/`bytemuck`/conversões seguras.

## Inteiros, índices e binários (recomp / parsers)
- Em release, aritmética inteira faz wrap silencioso: conferir `checked_*`, `saturating_*` ou `wrapping_*` intencional em endereços, offsets, LBA, tamanhos e contadores.
- Casts `as` (`usize as u32`, `i32 as u32`, `u64 as usize`) truncam ou mudam sinal silenciosamente: preferir `try_from` em fronteiras externas/binárias.
- Indexação direta `slice[i]` entra em panic se `i` vier de entrada/ROM/save/rede: usar `.get(...)` com erro explícito.
- Endianness explícita (`from_le_bytes`/`from_be_bytes`) em formatos binários (PS1/PS2/ISO/ELF/save).

## Erros e panics
- `.unwrap()` / `.expect()` proibidos em caminhos alcançáveis por entrada do usuário, arquivo, rede ou estado de emulação corrompido (aceitável apenas em testes ou invariante provada imediatamente acima).
- `let _ = ...` ou `.ok()` descartando erro de escrita/I/O/flush/lock precisa de justificativa real.
- `todo!()` / `unimplemented!()` em código de produção alcançável é `Must`.

## Concorrência e memória
- Ordem consistente de travamento quando houver múltiplos `Mutex`/`RwLock`; nunca manter guard atravessando `.await` ou callback externo/reentrante.
- `Ordering::Relaxed` só quando não sincronizar outros dados; publicação de estado compartilhado exige `Acquire`/`Release` (ou `SeqCst`).
- Checar clones/alocações (`Vec`, `String`, `format!`) dentro de loops quentes (CPU/GS/SPU2/render).
- `Drop` não deve dar panic (double panic aborta processo).
