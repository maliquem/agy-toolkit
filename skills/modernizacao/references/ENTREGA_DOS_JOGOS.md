# Entrega canônica dos jogos modernizados

**Fonte canônica no `agy-toolkit`:** esta é a especificação padrão para entrega, empacotamento, verificação e limpeza de jogos modernizados (PC e Console Recomp) e traduções.
- **Ordem obrigatória:** `1. GitHub` → `2. Pastas de entrega` → `3. Conferir` → `4. Apagar temporários` → `5. Responder` (em até 10 linhas). **Nunca apagar nada antes de conferir as pastas de entrega.**

## 1. GitHub (repositório privado)
- Um repositório privado por jogo ou série (em inglês, com hífens, ex.: `Corum-Series-Project`):
  - Criar: `gh repo create maliquem/<nome> --private`
  - Conferir visibilidade antes de enviar: `gh repo view maliquem/<nome> --json visibility` tem de retornar `PRIVATE`. Só então `git push`.
- Projeto sem git: criar `.gitignore` antes do primeiro commit.
- **O que vai:** código-fonte, programas/ferramentas, textos traduzidos, glossário, bíblia, patches binários, fontes livres com licença, manuais e documentos.
- **O que NÃO vai:** jogo original, ISO/BIN/ROM, executável ou DLL do jogo, arte extraída, texturas ampliadas (ficam na pasta de entrega), saves, fontes proprietárias (ex.: Microsoft).
- **Varredura obrigatória no histórico inteiro antes do `push`:** conferir que não há senha, chave, token, arquivo original do jogo nem arquivo acima de `100 MB` (limite do GitHub). Achou: parar e avisar.
- Apenas branch; nada de release, tag, `--force` ou reescrever histórico sem pedido explícito. Commits em português, sem linha de atribuição (`Co-Authored-By`, `Generated with`).

## 2. Pastas de entrega (`D:\Jogos Modernizados\`)
- **Raiz padrão:** `D:\Jogos Modernizados\<Nome do jogo em inglês>\` (evitar encher o `C:`). Criar apenas a pasta do jogo atual e nunca tocar nas pastas de outros jogos.
- **`Mod\`:** tudo o que é necessário para instalar num jogo original limpo — instalador ou patch, DLLs do mod, textos traduzidos, fontes permitidas, texturas 2x, artes ampliadas, manual em inglês e português, `LEIA-ME.txt` / `README.txt` curto.
- **`Jogo completo\`:** somente para jogos que **NÃO** são da Steam — jogo completo com o mod aplicado e texturas prontas para abrir direto.
  - **Jogos da Steam:** gerar **apenas `Mod\`** (nunca copiar os arquivos originais do jogo da Steam).
  - **Jogos de console (Recomp / ISO):** `Mod\` com o patch/ferramentas; `Jogo completo\` com a imagem já traduzida (e o programa do Recomp, quando houver).
  - Jogos em várias partes/capítulos: uma subpasta por parte.
- **Texturas HD / 2x ligadas de fábrica:** tanto numa instalação limpa via `Mod\` quanto em `Jogo completo\`, as texturas 2x/HD vêm **ligadas por padrão**. Sem o pacote de texturas presente, o jogo deve abrir normalmente em 1x original sem erro.
- **Regra de artes (Gemini vs. JaNai e laterais 16:9):**
  - Arte do gerador (Gemini / Nano Banana 3) é a principal; JaNai fica para onde não há versão do gerador ou onde ela foi recusada/falhou em inspeção.
  - Para cenas estritamente `4:3` sem outpainting `16:9` entregue, usar molduras artísticas derivadas do jogo (`A19`) por padrão nos perfis Recomendado e Máximo até o outpainting `16:9` (`A21`) assumir com alinhamento central de `0,0 px` (Original em preto liso).
  - Em jogos onde o motor exibe apenas o miolo `4:3`, recortar o centro exato pelo mapeamento usado no projeto.
- **Autonomia e portabilidade estrita:** copiar arquivos reais (zero atalhos, hardlinks ou junções apontando para `C:\src`). Zero caminhos fixos de `C:\src` ou usuário local em `.ini`, `.bat`, scripts ou código.
- **Proteção aos dados do jogador:** se a pasta de entrega já existir, nunca apagar nem alterar saves, fotos ou opções da usuária (conferir antes e depois); guardar arquivos substituídos para reversão até confirmação.

## 3. Conferir antes de apagar qualquer coisa
1. **Integridade de arquivos:** contar arquivos e comparar hashes (`SHA-256`) entre origem e `Mod\` / `Jogo completo\`.
2. **Teste de instalação limpa:** instalar a partir de `Mod\` sobre uma cópia limpa do jogo e verificar abertura e reversão.
3. **Teste do jogo completo (em janela escondida e no mudo):** abrir `Jogo completo\` escondido e mudo até a primeira fala ou mapa, salvar e carregar. *(Em jogos da Steam, não mexer nos saves da instalação da Steam.)*
   - Nota: se uma instrução ativa pedir atualização apenas de texturas sem abrir o jogo, validar por hash, contagem, tamanho e formato contra os arquivos que o jogo lê.

## 4. Apagar temporários (com segurança)
- Somente após concluir e conferir as etapas 1–3, e somente dentro da pasta do próprio projeto e dos temporários da própria sessão:
  - **Pode apagar:** cópias de teste já conferidas, pastas `build` intermediárias, `dist` antigo, fotos/logs/despejos/medições antigos, extrações regeneráveis por script, worktrees já integrados (`merge` + `push`).
  - **Nunca apagar:** o jogo original (`Jogos\`, `source\`, `imagem\`, ISOs) e a instalação da Steam; saves e configurações da usuária; código-fonte, traduções, bancos do GameTrans, documentos e ferramentas; entradas necessárias para aplicar futuras artes do Gemini; pastas `build-dev`, `build-pgogen` e qualquer pasta com `ref`, `gold` ou `perfil` no nome; pastas compartilhadas externas ao projeto.
  - **Nunca apagar** trabalho não commitado ou não enviado ao repositório privado.
  - **Junções do Windows:** sempre remover a junção antes com `[IO.Directory]::Delete($caminho)` — exclusão recursiva (`Remove-Item -Recurse` / `rm -rf`) atravessa a junção e apaga os dados originais.
  - Na dúvida se um artefato ainda é necessário: manter e informar na resposta.

## 5. Resumo final (até 10 linhas para a coordenadora)
1. Caminhos das pastas de entrega (`Mod\` e `Jogo completo\`) e tamanho de cada uma.
2. URL do repositório GitHub e confirmação explícita de visibilidade `PRIVATE`.
3. Espaço liberado (GB) e o que foi mantido por cautela.
4. O que não foi testado.
5. O que falta (ex.: artes pendentes do Gemini) e o comando exato para aplicar depois.

## Regras operacionais do PC e fila
- Trabalhos pesados (`cargo`, `cmake`, `ninja`, recomp, testes, jogos em teste) rodam sempre pela fila (`build_and_test` / `fila-build.ps1`), um por vez quando exclusivos, em prioridade `BelowNormal` (exceto medições exclusivas `sozinho` / `Medição`).
- Copiar entregas para `D:` uma pasta por vez para evitar contenção de disco.
- Todo jogo de teste roda em janela escondida e **no mudo**, encerrando exclusivamente pelo `PID` da instância criada.
