# PS2 com PS2Recomp

O projeto público é experimental. Contar com trabalho de motor (VU1, GS, IOP) além do jogo. Se a pessoa já tem um fork avançado na máquina, começar por ele e ler o guia dele. Fatos conferidos em 2026-12 em dois jogos que chegaram a cidade, masmorra e batalha com som.

## 1. Peças
- `ps2_analyzer`: lê o ELF e escreve o TOML. `ps2_recomp config.toml`: gera C++. `ps2xRuntime`: memória, kernel, GS, VU, som, controle. `ps2xIOP`: roda os módulos `.IRX` originais.
- Requisitos: CMake 3.20+, C++20, MSVC ou Clang, SSE4/AVX.
- BIOS não é necessária nesse caminho: o kernel é imitado e os módulos do IOP vêm do disco da pessoa.

## 2. Do disco ao título
1. `disco.py raiox` e `extrai`. `SYSTEM.CNF` traz `BOOT2` (o ELF), versão e modo de vídeo. CD de PS2 tem setor de 2352 bytes: nunca ler o `.bin` corrido.
2. Limites de função. Jogo comercial quase sempre vem sem símbolos: abrir no Ghidra e rodar `ps2xRecomp/tools/ghidra/ExportPS2Functions.java`, que gera TOML e CSV. O `ps2_analyzer` sozinho serve para teste rápido ou ELF com símbolos.
3. `[general]`: `input`, `output`, `ghidra_output`, `single_file_output = false`, `patch_syscalls = false`, `patch_cop0 = true`, `patch_cache = true`. Pouca memória: `low_memory_mode = true` ou `output_worker_threads = 1`.
4. `stubs = ["sceCdRead@0x00123456", ...]` liga endereço a função conhecida do runtime. O endereço é o **começo** da função, só vale para aquele ELF, e o nome tem de existir na lista do runtime.
5. Compilar e abrir. Ordem dos bloqueios: função não encontrada → chamada de sistema que falta → leitura de disco → módulos do IOP → GS.
6. `ret0@`, `ret1@`, `reta0@` só para descobrir se a chamada importa. Cada um que ficar é dívida anotada, com conserto antes da fase 5.
7. Remendo por jogo: módulo com `PS2_REGISTER_GAME_OVERRIDE(nome, elf, entrada, crc32, fn)`. Preso ao CRC, não atinge outro jogo.

## 3. O que imitar e o que rodar de verdade
- **IOP:** rodar os `.IRX` do disco. Driver de som próprio é regra, e imitar por fora dá música errada.
- **VU1:** interpretar primeiro (é a verdade), depois JIT conferido contra o interpretador par a par (`PS2X_VU1_CHECK=1`, diferenças = 0).
- **GS:** começar por 1x exato em computação ou software, depois o caminho rápido em escala, sempre com o 1x como juiz.
- **Vídeo (IPU/`.PSS`):** o caminho de `sceMpeg*` depende de threads e de fim de fluxo certo; é onde a abertura trava.

## 4. Testar
- Variáveis do runtime: `PS2X_HIDDEN_WINDOW=1`, `PS2X_CONFIG`, `PS2X_INPUT_SIM`, `PS2X_PRESENT_DUMP_REQ`, `PS2X_SAVESTATE_LOAD`, `PS2X_SAVESTATE_HASH_LOG`, `PS2X_AUDIO_DUMP`, `PS2X_GS_SCALE`, `PS2X_GS_SCALE_CHECK`, `PS2X_VU1_CHECK`, `PS2X_PROF`. São do fork testado; achar as da sua cópia com `grep -rho 'getenv("PS2X_[A-Z0-9_]*'`.
- O memory card do runtime é o de verdade (`mc0` ao lado do ELF). Teste roda numa cópia da pasta; nunca salvar no cartão da pessoa.
- Oráculo: PCSX2 em modo Software, mesma cena. O PCSX2 tem o servidor PINE: TCP em `localhost`, porta 28011 no Windows, lê e escreve memória, salva e carrega estado, sem controlar botão. Um pedido por vez.
- Testes de unidade do runtime a cada mudança: anotar quantos passavam **antes**, para não culpar a mudança por falha antiga.

## 5. Tela larga e resolução
- 3D: achar onde a câmera monta a projeção e onde ela vai para a VU1. Mexer nos dois: o recorte (`CLIP`) usa o mesmo número.
- Interface separada do 3D pela lista de desenho do jogo, não por adivinhação de textura. Retrato com transparência sobre a cena some se for para a camada errada.
- Efeitos de tela cheia usam tamanhos do jogo (512x224, 640x448). Medida fixa no código do motor quebra no próximo jogo.
- Quadro entrelaçado em 224 linhas com meio ponto de salto: tratar o modo progressivo antes de julgar tremor.
