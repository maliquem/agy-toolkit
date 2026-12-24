# Outros consoles

O método é o mesmo (raio-X, título, fidelidade, velocidade, recursos, pacote). Muda a ferramenta e o que falta nela. Consulta de 2026-12-24: reler a página do projeto antes de prometer.

## N64
- N64Recomp gera C a partir da ROM **mais um ELF com metadados** e um TOML. Sem decompilação ou símbolos do jogo, a primeira tarefa é criá-los (splat, Ghidra).
- N64ModernRuntime dá sistema, saves e carga de overlays; RT64 desenha com resolução alta e tela larga. Conferir a licença do runtime no arquivo do repositório: a página diz GPL-3.0.
- Limites do autor: overlay de RSP e relocação por TLB não prontos. Microcódigo de RSP por jogo é trabalho à parte.
- Procurar primeiro a decompilação do jogo: muda o prazo mais que qualquer outra coisa.

## Xbox 360
- XenonRecomp: XEX para C++, com TOML e tabela de `switch`. **Não traz runtime.** Faltam MMIO, exceções e parte do VMX. Pede Clang 18+.
- XenosRecomp trata shaders. ReXGlue junta recompilador e runtime (BSD-3-Clause, com trechos do Xenia), em começo de desenvolvimento.
- A cópia da pessoa já tem de estar legível.

## GameCube e Wii
- DolRecomp: DOL e REL para C ou LLVM; mapa de símbolos opcional. Vídeo, som e controle são seus. Código que se modifica é marcado para revisão, não tratado.
- REL são os overlays deste console: relocação conhecida e documentada, bom sinal.

## SNES, GBA, NES
- snesrecomp, gbarecomp, nesrecomp: ROM para C com runtime. Ler a lista de chips e mapeadores não suportados antes de começar. snesrecomp pede MinGW no Windows. gbarecomp pede a BIOS da pessoa.
- Jogo todo em sprite: nada de ampliar ou filtrar figura. O ganho está em tela larga real, tradução, controle e conforto.

## Sem rota pronta
- Dizer isso primeiro. Opções a oferecer: esperar, modificar um emulador livre (respeitando a licença dele), ou inserir tradução e melhorias na própria imagem.
- Escrever um recompilador do zero só com pedido claro: é projeto de meses. O menor começo útil é decodificador testado instrução por instrução contra a documentação, mais um executável pequeno de teste.

## Ferramentas de análise
| Ferramenta | Para quê | Licença |
|---|---|---|
| Ghidra | limites de função, tipos, leitura | Apache-2.0 |
| splat | separar binário de N64, PS1, PS2, PSP | MIT |
| rabbitizer | decodificar MIPS, inclusive GTE, R5900, RSP | MIT |
| spimdisasm | desmontar MIPS | conferir |
