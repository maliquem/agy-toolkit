<p align="center">
  <img src="assets/logo.png" width="148" alt="AGY Toolkit Logo" />
</p>

<h1 align="center">AGY Toolkit</h1>

<p align="center">
  <strong>Unified Antigravity Mega-Plugin Suite for Windows (EN / PT-BR)</strong><br/>
  Live MCP App monitor · Windows file shortcuts · Dynamic model router · Media compression · KV cache &amp; <code>agy-memory</code> inbox guards · Native <code>agy-engine</code> (<code>agy-search</code>, <code>agy-find</code>, <code>agy-media</code>, <code>agy-slim</code>, <code>agy-guard</code>, <code>agy-review-gate</code>, <code>agy-code</code>, <code>agy-memory</code>, <code>agy-lab</code>) · Portable <code>agy-probe</code> &amp; <code>agy-vision</code> MCPs · 14 workflow skills
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-2.3.0-3b82f6?style=flat-square" alt="Version 2.3.0" />
  <img src="https://img.shields.io/badge/platform-Windows-0ea5e9?style=flat-square" alt="Windows" />
  <img src="https://img.shields.io/badge/languages-EN%20%7C%20PT--BR-22c55e?style=flat-square" alt="Languages EN | PT-BR" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.5-8b5cf6?style=flat-square" alt="Node >=22.5" />
  <img src="https://img.shields.io/badge/PowerShell-7%2B-1e40af?style=flat-square" alt="PowerShell 7+" />
  <img src="https://img.shields.io/badge/tests-128%2F128%20passing-16a34a?style=flat-square" alt="Tests 128/128 passing" />
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.pt-BR.md">Português (BR)</a>
</p>

---

## Visual Tour

### Live Monitor — Dark Mode (English, Wide View)
Real-time activity feed across all hooks and MCP servers, media savings KPIs, live build queue, active subagents, background tasks, Windows power plan, `agy-memory` inbox, 9/9 native health checks, quick toggles, and instant settings:

<p align="center">
  <img src="assets/screenshots/monitor-en-dark.png" alt="AGY Toolkit Live Monitor — Dark Theme (English)" width="900" />
</p>

### First-Run Dependency Setup & Light Mode (Português BR)
Switch seamlessly between **PT** and **EN** from the header toggle. When any dependency is missing, the monitor surfaces an onboarding banner with one-click **Install missing** and **Copy command** actions:

<p align="center">
  <img src="assets/screenshots/monitor-pt-light.png" alt="AGY Toolkit Live Monitor — Light Theme (PT-BR) with Missing Dependencies Setup Banner" width="900" />
</p>

### Side-Pane Controls, Carbon Loop & Inline Windows Shortcuts

<table>
  <tr>
    <td width="48%" align="center" valign="top">
      <strong>Side-Pane Quick Controls &amp; Settings</strong><br/><br/>
      <img src="assets/screenshots/monitor-controls-en.png" alt="AGY Toolkit Controls and Quick Settings (420px side pane)" width="340" />
    </td>
    <td width="52%" align="center" valign="top">
      <strong>Carbon Loop Tab (Live Cycles &amp; Post-Session <code>/analise</code>)</strong><br/><br/>
      <img src="assets/screenshots/monitor-carbon-loop.png" alt="AGY Toolkit Carbon Loop Orchestrator Tab with Server Controls and Post-Session Review" width="370" />
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center" valign="top">
      <strong>Inline Chat Shortcuts (<code>abrir-windows</code>)</strong><br/><br/>
      <img src="assets/screenshots/windows-shortcuts.png" alt="Windows File and Folder Shortcuts Inline Card" width="520" />
      <br/><br/>
      <sub>Open generated HTML reports, images, files, or local folders directly in your default browser/app or Windows Explorer — right from the chat thread, in English or Portuguese.</sub>
    </td>
  </tr>
</table>

---

## Complete Feature Set

AGY Toolkit unifies **8 MCP servers**, **6 lifecycle hooks** (including `SessionStart` workspace snapshots), **2 interactive MCP Apps**, **14 workflow skills**, and an **automated Windows installer** into one zero-config plugin.

### 1. Live Monitor MCP App (`modules/dashboard/` → `agy-toolkit_router/abrir_monitor`)
- **Bilingual (`EN` / `PT-BR`)**: Header **PT | EN** switch + `Auto` mode persisted in `~/.gemini/config/agy-toolkit.json` and shared with `abrir-windows`.
- **Unified Activity Feed (`modules/shared/activity.mjs`)**: Live 2.5s stream of hook and MCP actions with module filter chips, instant search, automatic secret redaction, and safe log rotation.
- **Live Environment (`modules/dashboard/lib/runtime.mjs`):** Reads local Antigravity state directly (`<5ms` cached) to display running/waiting build queue processes, active subagents (role, type, model, session), non-queued background tasks & timers, and the active Windows power plan / GPU lock status.
- **Offline Session Metrics (`modules/dashboard/lib/transcript_metrics.mjs`):** Analyzes recent local `transcript.jsonl` files (`cache hit`, `turns / 10 ops`, `stalls >60s`, average tool return bytes) directly inside the Health pane and diagnostics output.
- **Environment Health & Onboarding**: Verifies all **9/9 native AGY checks** (`agy-search`, `agy-find`, `agy-code`, `agy-vision`, `agy-probe & desktop`, `agy-media`, `agy-lab`, `agy-memory & inbox`, `agy-slim & guard`, with optional legacy fallbacks). Displays an actionable banner + Health card button to launch the guided dependency installer whenever anything is missing.
- **Carbon Loop Integration (`modules/dashboard/lib/carbon_loop.mjs` + `ls-bridge.json`):** Zero-config pairing with [Agy-gemini-orchestrator](https://github.com/maliquem/Agy-gemini-orchestrator) — automatic Antigravity LS bridge (`ls-bridge.json`), one-click **Start/Stop server** with live `/healthz` online detection, **Copy MCP URL** & pairing code, verified Tailscale Funnel detection + one-click activation, inline **Quick Setup** (`publicUrl`, Pareto `defaultExecutor`, and `Auto post-session /analise` toggle), and dedicated post-session `/analise` review card inside each cycle.
- **Quick Controls, Settings & Diagnostics**: Toggle `Model Router`, `Media Slim`, `Cache Guard`, and `Inbox agy-memory` live; tune KV cache warning threshold (`80K`–`200K`), Media Slim max image edge (`768px`–`1920px`), and Router max tier (`Hydrogen High` → `Helium XHigh` → `Neon High` → `Neon XHigh` → `Carbon High`); open config/log folders in Explorer; or copy a secret-redacted diagnostics report (including Carbon Loop status) in one click.

### 2. Windows Shortcuts (`modules/abrir-windows/` → `agy-toolkit_windows`)
- `mostrar_atalhos`: Renders a compact inline chat card with **Open in Browser / Default App**, **Open in Explorer**, and **Copy** buttons. Accepts both English (`path`, `label`, `items`) and Portuguese (`caminho`, `rotulo`, `itens`) arguments.
- `abrir_externo`: Opens a local file in its default Windows application (injection-safe via env vars) or reveals it with `explorer.exe /select`.

### 3. Dynamic Model Router (`modules/model-router/` → `agy-toolkit_router` + `PreToolUse`)
- Automatically classifies task complexity in **English and Portuguese** across **5 Pareto-optimal engineering tiers** (`Helium Medium` → `Hydrogen High` → `Helium XHigh` → `Neon High` → `Neon XHigh`, routing `/desempenho`/hot-path optimization, high-craft visual/interpolation/DSP/graphics features, transactional `MVCC`/`WAL`/`snapshot isolation`, code-fixing root-cause/subtle-bug tasks, standard asymmetric `/analise`, 1st-gear `/auditoria` on general repos/modules, and 1st retry to `Neon High`, and reserving `Neon XHigh` strictly for recomp/Vulkan/GS/SPU2, hard concurrency/deadlocks/race conditions/UB, security/crypto, 2nd-gear `/auditoria` on critical systems or `[audit-max]`/`auditoria pré-release máxima`, critical or `Neon XHigh`-parent `/analise`, and 2nd retry after `Helium XHigh` or `Neon High` failure; high-craft visual/DSP features escalate to `Neon XHigh` when paired with low-level GPU/Vulkan/recomp) plus **3 Pareto literary translation tiers** (`Helium High` for ~88% general scenes/VWF shorten, `Neon High` for key scenes/cross-scene voice review/Step 4 votes, and `Carbon High` — most advanced model on Gemini — for Localization Bible/Glossary and poetry/jokes/puns, keeping Claude strictly opt-in via `[use-claude]`). Outside Bible bootstrap and poetry/jokes/puns, `Carbon High` remains strictly opt-in (`[use-carbon]` or 3rd-attempt escalation after Neon failure) with automatic backward-compatible migration of legacy configs onto the `0..5` scale (`tierScaleVersion: 2`). Code `/analise` uses **asymmetric cross-model routing** rather than blind `Model: "inherit"` (Tier 0/micro-edits/docs/pure CSS → `Hydrogen High`; `Hydrogen High` multi-file/`Helium XHigh`/`Neon High`/Carbon parent → `Neon High`; `Neon XHigh` parent or critical domains → `Neon XHigh`), while active Claude sessions safely inherit (`Model: "inherit"`) only for literary translation `/analise` (falling back to `Neon High`/`Neon XHigh` if quota is exhausted).
- Intercepts `invoke_subagent`, `swarm add`, `agy` CLI invocations, and `ConversationService/CreateConversation` HTTP commands via `PreToolUse` to pick the exact subagent enum (`flash`, `Gemini Hydrogen (High)`, `Gemini Helium (High)`, `Gemini Helium (XHigh)`, `Gemini Neon (High)`, `Gemini Neon (XHigh)`, `Gemini Carbon (High)`, or `inherit` only for literary translation `/analise` in an active Claude session).
- Respects `[keep-model]` / `[no-route]`, A/B model benchmark sessions, `[use-carbon]`, `[use-claude]`, browser subagent defaults (`flash` / `Helium Medium`), and `flash` caps on UI visual QA and deterministic `agy-vision` QA.
- Exposes MCP tools: `route_prompt` (dry-run classifier), `open_session` (routed `CreateConversation`), and `routing_stats`.

### 4. Media Slim (`modules/media-slim/` → `PreInvocation` + `PreToolUse`)
- **`PreInvocation` upload compression**: Silently shrinks oversized images, videos, and audio files in `.user_uploaded/` via FFmpeg, with idempotent state tracking and `[full-res]` pinning.
- **`PreToolUse` non-destructive previews**: Redirects `read_file` on large images (`>1280px`) to a cached preview while keeping original files **100% untouched byte-for-byte** (preserving PNG/WebP RGBA alpha and automatically skipping `ocr`, `golden`, and `full-res` folders).

### 5. Inbox & KV Cache Guard (`modules/inbox-and-cache-guard/` → `PreInvocation` + `PreToolUse`)
- **Cross-Project `agy-memory` Inbox**: Automatically notifies interactive sessions (never subagents) when pending agent-to-agent messages exist for the active workspace (emits `[agy-memory inbox]`, with automatic one-time migration from legacy `ai-memory` SQLite).
- **5-Minute KV Cache Cliff Guard**: Tracks total active context (`input_tokens + cache_read_tokens`, resetting cleanly after `/compact` `CHECKPOINT` steps) and warns before running long blocking commands when context exceeds the configured threshold (`120K` default).
- **Micro-Skills Extractor (`extract-micro-skills.mjs`)**: Scans session transcripts to extract recurring failed→succeeded retry patterns into `.agents/micro-skills.md`.

### 6. Dev Toolbox (`modules/dev-toolbox/` → `agy-toolkit_tools`)
| Tool | Purpose |
| :--- | :--- |
| `fast_search` | Native `agy-search` (`agy-engine`, with `rg`/`fd` fallback) search (`eager: true`) with single or batch `queries[]` (up to 15 mixed `regex`, `text`, `glob`, and read-only `git` queries), `<8KB` cap, and spill-on-overflow (`spillPath`). |
| `fast_find` | Native `agy-find` (`agy-engine`, with `fd` fallback) file/directory listing (`eager: true`, replaces slow shell `Get-ChildItem`/`ls`) with spill-on-overflow. |
| `quick_outline` | Zero-dep multi-language symbol/section outline (`outline` / `skeleton`) for 1–25 files (JS/TS, Python, C/C++/Rust/Go/Java/C#, PowerShell, Shell, HTML/Vue/Svelte, CSS, MD, JSON/YAML/TOML) under `<8.6KB` with spill-on-overflow. |
| `data_query` | Reads JSON, JSONL, CSV and TSV without inline Python (`eager: true`), over one file or a glob: structure, filters, chosen fields, counts per group with sum/avg/min/max, sorting. Answers stay under `12KB`. |
| `img_inspect` | Batch-inspects up to 24 images: RGBA alpha stats, non-transparent bbox, most frequent colors, and numeric diff vs. golden reference, whole or inside a region. `saveTo` crops, shrinks and converts. |
| `img_contact_sheet` | Builds labeled `<=1280px` checkerboard contact sheets (1–16 images) for single-read visual QA. |
| `bin_inspect` | Header magic detection (`ELF`/`TIM`/`TIM2`/`ISO9660`/`BIN2352`/`PNG`/`RIFF`), hexdump, `struct` unpack (single or a table of records), search for several hex or text patterns at once, and ASCII/UTF-8/Shift-JIS string extraction. |
| `read_session_clean` | Reads another Antigravity conversation `transcript.jsonl` by UUID with thinking/noise stripped (~80% fewer tokens). |

### 7. Recomp Lab (`modules/recomp-lab/` → `agy-toolkit_lab` + `scripts/preparo-medicao.ps1`)
| Tool / Script | Purpose |
| :--- | :--- |
| `queue_status` | Instant read of `%LOCALAPPDATA%\fila-build` points, running/waiting jobs, and history. With `jobId`, waits for a long job and returns its result. |
| `build_and_test` | Executes builds/tests via `fila-build.ps1 -Resumo`, returning lean JSON (unique errors, warnings, tail, log path) with guaranteed process-tree termination on timeout. After 150 s, this tool, `game_smoke` and `perf_run` answer with a `jobId` and keep running, so the client's 3-minute call limit no longer kills the build. |
| `game_smoke` | Runs a script (`esperar 120`, `apertar start`, `foto shot.png`) on a hidden, muted psxrecomp (PS1) or PS2Recomp game via native `agy-engine v1.0.0` (`lab-smoke` + `lab_image`, falling back to bundled `jogo.py`/`imagem.py` on user override or `AGY_ENGINE_DISABLE=1`), with optional golden diff; port `4370` is refused. PS1 games need `PSX_DEBUG_TOOLS=ON` and play on a temporary copy of the saves; PS2Recomp games use their real memory card. |
| `perf_run` | Chains `preparo-medicao.ps1` (30 s clean CPU/GPU window + power plan + GPU clock lock) + `fila-build.ps1 -Sozinho` + native `agy-engine v1.0.0` (`lab-measure`: exact small-sample Mann-Whitney U DP, paired ABAB Wilcoxon signed-rank `wilcoxon_p`, and Hodges-Lehmann shift, with `medir.py` fallback on user override or `AGY_ENGINE_DISABLE=1`), guaranteeing power/GPU restoration on exit or timeout. |

**Low priority:** everything the queue starts runs at `BelowNormal`, and the agents are lowered too when a session starts, so the PC stays usable at 100% CPU. Measurements (`sozinho`, type `Medição`) stay at normal priority. `scripts/pc-leve.ps1` lowers what is already running; `-Normal` undoes it.

### 8. Native Polyglot `agy-code` Intelligence (`modules/shared/ripwire-launcher.mjs` → `agy-toolkit_code`)
- Pure-Rust zero-`cc` 15-tool polyglot MCP server inside `agy-engine mcp-code` (`for`, `find_symbol`, `find_referencing_symbols`, `fetch_body`, `impact`, `affected`, `slice`, `edit_check`, `quality_delta`, `doc_drift`, `batch`, plus `ffi_bridge`, `recomp_symbol_map`, `diff_callers`, and `context_pack`) across 8 language families (Rust, C/C++, JS/TS, Python, PowerShell, WGSL/HLSL/GLSL shaders, GDScript, and PS1/PS2 recomp symbol tables/TOML overlays) with incremental persistent disk + warm memory cache.
- Routes automatically to `agy-engine` by default, with legacy `ripwire.exe` fallback via `RIPWIRE_FORCE_LEGACY=1`, `AGY_ENGINE_DISABLE=1`, or explicit `RIPWIRE_BIN`.

### 8b. Native Dual-Hemisphere `agy-memory` (`modules/shared/agy-memory-launcher.mjs` → `agy-toolkit_memory`)
- Pure-Rust zero-`cc` 9-tool dual-hemisphere memory MCP server inside `agy-engine mcp-memory` (`memory_search`, `memory_zoom`, `memory_timeline`, `memory_about`, `memory_vaccine`, `memory_inbox`, `memory_message_pop`, `memory_message_send`, `memory_stats`), retiring external `ai-memory.exe` and its `:49374` HTTP/SQLite daemon.
- **Episodic hemisphere**: incremental watermarked readers for Antigravity transcripts, Carbon Loop `state.json`, and Claude Code logs; Refusal Shield; 768-bit 1-bit `POPCNT` Hamming shortlist + 256-entry byte LUT asymmetric reranking + BM25 RRF; isolated lanes (`transcript`, `tool`, `document`, `procedural`); `since_top` decision chains; `leanReply` byte-budget token sculptor; `Repeats` cross-session cluster detection; and in-process `memory_about` coupling to `agy-code`.
- **Procedural hemisphere**: typed cross-project inbox with one-time non-destructive migration from legacy `memory.sqlite`, error-signature → verified-fix vaccines, and KV-cache-safe `SessionStart` checkpoint facts.

### 9. Portable `agy-vision` Deterministic QA (`modules/shared/agy-vision-launcher.mjs` → `agy-toolkit_vision`)
- 13-tool deterministic video, audio, and localization QA MCP server (`av_verify_visual`, `av_capture_html`, `av_setup_ocr`, `av_check_dump`, `av_run_scene`, `av_run_batch`, `av_suite_status`, `av_diff_golden`, `av_promote_golden`, `av_build_gallery`, `av_check_l10n`, `av_plan_l10n`, `av_ocr_status`) auditing `--qa-dump` captures (`.rqabuf` intermediate GPU buffers, IEEE Float32 pre-clamp `.wav`, and `manifest.json`) and `.png` localization captures with dynamic PaddleOCR ONNX, `L10N_*` rules, `gametrans` integration (`insert_qa_vision` + pre-`xdelta` gate), 2×2 diagnostic boards (`diag_<RULE_ID>.png`), and a `qa_ledger.redb` anti-shortcut gate — complementing lightweight `img_inspect`/`img_contact_sheet` PNG checks.
- Automatically picks the newest (`mtime`) `agy-vision.exe` across local installs (`%LOCALAPPDATA%\Programs\agy-vision`, Cargo, WinGet) and the sibling `agy-vision` release build (`AGY_VISION_BIN` overrides; falls back to `PATH`).

### 9b. Native Focusless `agy-probe v1.0.0` + `agy-desktop` (`modules/shared/agy-probe-launcher.mjs` → `agy-toolkit_probe`)
- 7-tool native Rust Win32 inspection & focusless UI Automation MCP server (`probe_binary`, `probe_dir_audit`, `probe_run`, `probe_window`, plus `probe_ui_tree`, `probe_ui_act`, and `probe_ui_batch`): inspects and operates native Windows apps without stealing focus or writing plaintext snapshots to disk (in-memory `@s<snap>:e<id>` ring buffer, automatic `PrintWindow` + `agy-vision` GPU fallback, built-in `POLICY_DENIED` guard).

### 10. 14 Built-In Workflow Skills (`skills/`)
| Skill | Workflow |
| :--- | :--- |
| `agent-desktop` | Inspect and control native Windows apps via UI Accessibility tree without screenshots or focus stealing. |
| `analise` | Mandatory clean-context post-session (worktree/pre-evaluation), post-commit, and pre-merge review enforcing the implicit **Max-Quality & Optimization by Default (Anti-MVP)** standard via a `research` subagent with asymmetric cross-model routing (Tier 0/micro-edits/docs/pure CSS → `Hydrogen High`; `Hydrogen High` multi-file/`Helium XHigh`/`Neon High`/Carbon parent → `Neon High`; `Neon XHigh` parent or critical domains → `Neon XHigh`; active Claude safely inherits for literary translation), running `ponytail-review` + **Craft, SOTA & Optimization Bar** + language guides + `ripwire` pre-check and fixing all confirmed findings in the master session. |
| `auditoria` | Whole-repository quality/security/bloat audit with **2-gear routing** (`Neon High` 1st gear for general repos/modules; `Neon XHigh` 2nd gear for critical systems or `[audit-max]`/`auditoria pré-release máxima`), tracked in `docs/AUDITORIA.md`. |
| `compactar` | Prepares a lean preservation anchor before running `/compact`. |
| `desempenho` | Measurement-first CPU/GPU performance study and attack sheet before optimizing. |
| `documento` | High-density technical documentation format optimized for AI consumption. |
| `frontend-design` | High-craft web, native desktop (Rust GPUI, Iced wgpu, Slint, Direct2D), and WGSL UI design with OKLCH + APCA/WCAG contrast physics and deterministic `audit_ui_slop.py` checks. |
| `inserir-iso` | Validated PS1/PS2 ISO/BIN+CUE translation reinsertion (pixel-width VWF, LBA/ECC integrity, dual 1x/4x textures, hidden smoke test, `.xdelta`/`.ppf`). |
| `modernizacao` | End-to-end old PC game modernization (engine discovery, HD/4K borderless/DPI, native 16:9 & artistic borders, Split-Rate smooth motion, responsive mouse/gamepad mod menu, DirectDraw C++ kit, upscaled 2D/3D art, reversible installer, and canonical `EXIGENCIAS.md` / `ENTREGA_DOS_JOGOS.md` specs). |
| `ocr` | Game texture OCR, graphical translation, RGBA rendering, and interactive side-by-side HTML review form. |
| `recomp` | Takes a console game from disc to a native PC program: image x-ray (`disco.py`), tool selection, 13 gated phases, 79 requirements with proof (`painel.py`), 11 guides (PS1, PS2, other consoles, fidelity, pitfalls, testing, features, translation, release) and a package check against the disc (`confere_pacote.py`). |
| `revisar-traducao` | Dedicated 4-phase legacy translation audit, comedy/poetry/key-character pass, syntactic VWF reflow, and collision-free wave-parallel A/B polish (`Map -> Blind Judge -> Master Reduce`), supporting multi-game parallel diagnostics. |
| `traducao` | Full narrative-grade game localization pipeline (Bible + Glossary, multi-model tiering, texture QA, export packs). |
| `watcher` | Objective post-task read-only supervisor validating real diffs, test outputs, and acceptance criteria. |

---

## Dependencies & Third-Party References

On **first-time installation**, `scripts/install.ps1` inspects every dependency below and asks whether you want to install all missing ones automatically (with **SHA-256 verification** for GitHub releases).

### Runtime Prerequisites
| Dependency | Minimum Version | Role | Source |
| :--- | :--- | :--- | :--- |
| **Node.js** | `>= 22.5` (`node:sqlite`) | Runs all MCP servers, hooks, dashboard backend, and test runner | [nodejs.org](https://nodejs.org/) |
| **PowerShell** | `7.0+` (`pwsh`) | Runs `install.ps1`, `uninstall.ps1`, `preparo-medicao.ps1`, and lab scripts | [PowerShell/PowerShell](https://github.com/PowerShell/PowerShell) |
| **Python** | `3.10+` | Runs `img_helper.py` (`Pillow`) and optional Recomp Lab scripts | [python.org](https://www.python.org/) |
| **WinGet** | Built into Windows 10/11 | Auto-installs native CLI packages (`rg`, `fd`, `ffmpeg`, `Python`) | [microsoft/winget-cli](https://github.com/microsoft/winget-cli) |

### Auto-Installed Dependencies (9 Checked by `install.ps1` · 9 Monitored Live)
| Dependency | Used By | Auto-Install Method (`install.ps1`) | Official Reference |
| :--- | :--- | :--- | :--- |
| **ripgrep (`rg`)** | `dev-toolbox` (`fast_search`) | `winget install -e --id BurntSushi.ripgrep.MSVC` | [BurntSushi/ripgrep](https://github.com/BurntSushi/ripgrep) |
| **fd (`fd-find`)** | `dev-toolbox` (`fast_find`) | `winget install -e --id sharkdp.fd` | [sharkdp/fd](https://github.com/sharkdp/fd) |
| **FFmpeg** | `media-slim` (image/video/audio compression) | `winget install -e --id Gyan.FFmpeg` | [ffmpeg.org](https://ffmpeg.org/) |
| **Pillow (`PIL`)** | `dev-toolbox` (`img_inspect`, `img_contact_sheet`) | `python -m pip install --upgrade --use-feature=truststore pillow` (with fallback) | [python-pillow.org](https://python-pillow.org/) |
| **ripwire** | `agy-toolkit_code` (C++/Rust symbol & impact MCP) | Latest GitHub Release + SHA-256 → `%LOCALAPPDATA%\Programs\ripwire` | [redhat-et/ripwire](https://github.com/redhat-et/ripwire) |
| **agy-vision (QA MCP)** | `agy-toolkit_vision` (deterministic `.rqabuf` + Float32 DSP QA MCP) | `cargo install` from sibling `agy-vision` checkout or GitHub (`-j 2 --locked`, with release fallback) | [maliquem/agy-vision](https://github.com/maliquem/agy-vision) |
| **agy-memory (`ai-memory` retired)** | `agy-toolkit_memory` + `inbox-and-cache-guard` + Live Monitor Inbox | Native inside `agy-engine` (legacy external `ai-memory.exe` only with `-LegacyExternalTools`) | Native `agy-engine` |
| **RTK (Rust Token Killer)** | Shell output compaction hooks + `%APPDATA%\rtk\config.toml` | Latest GitHub Release + SHA-256 + `rtk init -g --agent antigravity` | [rtk-ai/rtk](https://github.com/rtk-ai/rtk) |
| **Ponytail (Full mode)** | `analise` (`ponytail-review`) & `auditoria` (`ponytail-audit`) skills | `agy plugin install https://github.com/DietrichGebert/ponytail` + Full mode rules | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) |

### Recommended Companion Plugins & Optional Helpers
| Project | Purpose | Reference |
| :--- | :--- | :--- |
| **Antigravity Quota Guard (`agy-guard`)** | Context/quota protection (`config-templates/agy-guard.json`) | [Yaraill/antigravity-quota-guard](https://github.com/Yaraill/antigravity-quota-guard) |
| **Antigravity Usage Monitor** | Live titlebar tokens/sec & weekly quota capsule | [yuhuan-dev/antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) |
| **Your own Recomp Lab scripts** *(optional)* | `medir.py`, `jogo.py`, `imagem.py` or `preparo-medicao.ps1` in `~/.claude/scripts/` | Used instead of the copies shipped in `modules/recomp-lab/scripts/` and `scripts/`. A `fila-build.ps1` there replaces the built-in queue and must accept `-Resumo` |

---

## Installation & First-Time Setup

Clone the repository and run the installer:

```powershell
git clone https://github.com/maliquem/agy-toolkit.git
cd agy-toolkit
pwsh -NoProfile -File .\scripts\install.ps1
```

On **first-time install**, the script detects your language automatically, shows a checklist of all 9 dependencies, and prompts:

> `First-time install detected! Would you like to automatically install all N missing dependency(ies) now? [Y/n]`

### Installer Flags

```powershell
# Force English or Portuguese and save preference to ~/.gemini/config/agy-toolkit.json
pwsh -NoProfile -File .\scripts\install.ps1 -Lang en

# Unattended full setup: install all missing deps + remove legacy split plugins + safe config merge
pwsh -NoProfile -File .\scripts\install.ps1 -InstallDeps -RemoveLegacy -ApplyConfigs -Yes

# Also clone & register Agy-gemini-orchestrator for Carbon Loop (or auto-registers if already on disk)
pwsh -NoProfile -File .\scripts\install.ps1 -WithOrchestrator

# Skip dependency prompt
pwsh -NoProfile -File .\scripts\install.ps1 -SkipDeps

# Only check and install missing dependencies (also launched by the Live Monitor banner)
pwsh -NoProfile -File .\scripts\install.ps1 -InstallDepsOnly
```

> **Safe config merge (`-ApplyConfigs`) & Corporate TLS:** Creates timestamped `.bak.*` backups before touching existing files, merges only the `ai-memory` block into `~/.gemini/config/hooks.json`, uses Windows system certificates (`--use-feature=truststore` in `pip` + `NODE_USE_SYSTEM_CA=1`), and auto-registers `orchestratorDir` in `carbon-loop/config.json` without overwriting existing settings.

---

## Claude Desktop (Code tab) / Claude Code

The same repository is also a Claude plugin marketplace. The Antigravity plugin is unchanged.

```powershell
claude plugin marketplace add maliquem/agy-toolkit
claude plugin install agy-toolkit@agy-toolkit
```

- **Build queue hook:** heavy builds and tests run by Claude (Bash or PowerShell) use the same queue as Antigravity. Outside the queue, the hook blocks the command and gives Claude the `node …/fila-exec.mjs … --` prefix to put before the heavy part; nothing is rewritten, and the new command goes through normal permissions. Put `[no-queue]` in a comment inside the command to skip it.
- **MCP servers:** `windows`, `tools` (`data_query`, `img_inspect`, `img_contact_sheet`, `bin_inspect`), `lab`, `code` (`agy-code`), `perfhelper` (needs `perfhelper` in `PATH`), `vision` (`agy-vision`), `probe` (`agy-probe`), and `memory` (`agy-memory`).
- **12 skills:** all except `analise` and `auditoria`, which have their own Claude plugins (`frontend-design`, `modernizacao`, and `recomp` ship directly from `skills/`, while the remaining 9 are generated into `claude/skills/` by `node scripts/build-claude-skills.mjs`; run it after editing a generated source skill).
- **Scripts:** `jogo.py`, `medir.py`, `imagem.py` and `preparo-medicao.ps1` come with the plugin; `game_smoke` and `perf_run` need nothing else in `~/.claude/scripts/`.
- **Updates:** Claude reads the version from the root `plugin.json`. Bump it on every release, or installs from GitHub stay on the old copy.
- **Antigravity only:** live monitor, model router, media slim, KV cache and inbox guards.

---

## Configuration Files

All user settings live in `~/.gemini/config/` and can be adjusted live from the **Controls** tab:

| File | Key Settings |
| :--- | :--- |
| `agy-toolkit.json` | `language` (`"auto"` \| `"en"` \| `"pt-BR"`), `dismissedOnboarding`, `sessionSnapshot` (`true` default) |
| `model-router.json` | `enabled`, `minTier`, `maxTier`, `allowCarbonOnExplicitRequest`, `logDecisions` |
| `media-slim.json` | `enabled`, `optimizeUploads`, `optimizeReadFileImages`, `maxImageEdge` (`1280`) |
| `inbox-and-cache-guard.json` | `enabled`, `checkInbox`, `cacheWarnTokens` (`120000`), `longCmdMinTokens` (`120000`) |

---

## Uninstall

```powershell
pwsh -NoProfile -File .\scripts\uninstall.ps1
# Add -PurgeData to also remove agy-toolkit configs and activity logs
```

## Testing

```powershell
npm test
```

Runs every test suite (`128` unit and MCP stdio integration tests), including clean-PC fallback stubs for `recomp-lab`.
