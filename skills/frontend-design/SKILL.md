---
name: frontend-design
description: Design, build, redesign, and critique high-craft web and native desktop interfaces (HTML/CSS/React, Rust GPUI, Iced wgpu, Slint, Direct2D, WGSL shaders, and OS widgets) without generic AI slop or dated 2000s chrome. Combines aesthetic world commitment and surface modes (Impeccable), token-first typography and copy discipline (Anthropic frontend-design), material/light OKLCH + APCA/WCAG color physics (Taste Skill), matte low-profile iconography, deterministic slop auditing, and mandatory visual screenshot verification. Use whenever creating mockups, UI components, web apps, desktop app layouts, themes, visualizers, or design systems, or polishing existing frontends.
---

# Frontend Design (Web, Native Desktop & GPU Surfaces)

Craft interfaces that feel engineered for a real product and lighting environment rather than generated from a template.

## When to Use

- Creating greenfield web apps, HTML/CSS/React views, dashboards, or design systems.
- Designing or refactoring native desktop UIs (Rust GPUI, Iced `wgpu`, Slint, Direct2D/Win32, Wayland layer-shell) and WGSL fragment/compute visualizers.
- Polishing existing interfaces to remove AI slop, dated 2000s utility chrome, banding, or contrast failures.

## Steps

### 1. Commit to a Surface Mode and Aesthetic World

Classify the primary surface before touching tokens or layout so ornament never fights utility:

| Surface Mode | Job | Craft Standard |
| :--- | :--- | :--- |
| **Operate** | High-frequency tools, monitors, consoles, settings | Zero decorative bloat, crisp hierarchy, instant scannability, `tabular-nums` telemetry |
| **Experience** | Audio visualizers, OS widgets, ambient media, spatial canvases | Material depth, continuous motion physics, linear GPU shaders, restrained focal light |
| **Editorial-Read** | Long-form docs, reports, changelogs, readers | Optical measure (`58–68ch`), serene paper contrast, disciplined typographic rhythm |
| **Persuade** | Product pages, launchers, showcases | Decisive hierarchy, concrete visual proof, clear above-the-fold CTA |

- **Greenfield divergence:** Before committing to a final build on greenfield or major redesigns, sketch **3 distinct greenfield mockups** across genuinely different spatial grids, surface temperatures, and aesthetic worlds (see archetypes in [craft-and-anti-slop.md](references/craft-and-anti-slop.md)). Pick one world and hold every token to it.

### 2. Draft a Compact Two-Pass Token and Spatial Plan

- **Pass 1 — OKLCH Material & Dual Contrast Gate:**
  - Keep surfaces neutral-tinted rather than dead gray or oversaturated: clamp dark surface bases to `C <= 0.022` (`L = 0.145..0.160`) and light editorial surfaces to `C <= 0.016` (`L = 0.955..0.970`, `C <= 0.014` ideal).
  - Verify every text/surface pair against **both** APCA (`|Lc| >= 75` body, `|Lc| >= 60` large/secondary) and WCAG 2.2 (`>= 7.0:1` body/AAA, `>= 4.5:1` AA). Use downward `C` binary-search gamut mapping from [native-and-web-patterns.md](references/native-and-web-patterns.md).
- **Pass 2 — Typography, Spatial Budget & Copy:**
  - Pair an intentional display or humanist UI face with clean hierarchy; restrict monospace + `font-variant-numeric: tabular-nums` strictly to live numeric counters, hex/IDs, timestamps, and aligned metrics.
  - Keep primary identity, live state, and core controls **above the fold (`<= 760px` viewport height)**; move secondary configuration and diagnostics into progressive disclosure drawers or popovers.
  - Write human sentence-case copy: clear verbs, concrete nouns, placeholders `< 26` chars paired with real labels.

### 3. Eliminate AI Slop and 2000s Utility Chrome

Enforce all 18 rules in [craft-and-anti-slop.md](references/craft-and-anti-slop.md). Specifically ban:
- Default purple-blue (`indigo`/`violet` → `blue`) gradients, neon/glowing hairline borders, and gaudy 3D/glass icon badges (use matte, uniform `1.5px–1.75px` stroke iconography).
- Card-in-card nesting and thick left-border accent cards (`border-left: 4px solid ...`).
- ALL-CAPS monospace eyebrows, ASCII arrow chains (`->`, `=>`) in UI prose, metadata dot soup, and placeholder image URLs.
- Dated 2000s `<canvas>` `fillRect` bar wireframes and jagged polylines (use smooth spline/Catmull-Rom curves or anti-aliased SDF shaders).

For **native desktop & WGSL surfaces** (details in [native-and-web-patterns.md](references/native-and-web-patterns.md)):
- Render in **Linear sRGB** into an sRGB swapchain (`Bgra8UnormSrgb` / `Rgba8UnormSrgb`) with **1-LSB TPDF dither** before 8-bit quantization.
- Pass telemetry over lock-free `#[repr(C, align(16))]` triple buffers; clamp floating windows magnetically to monitor work areas (`WS_EX_TOOLWINDOW` + dynamic `WS_EX_TRANSPARENT` on Win11; `zwlr_layer_shell_v1` with GNOME/X11 fallback on Linux); step frame pacing down (`120/144 Hz -> 30 Hz -> 15 Hz -> 0 Hz` idle redraw suspension).

### 4. Run Deterministic Slop Check and Visual Screenshot Critique

1. Run the deterministic static audit on web/UI sources before rendering:
   ```bash
   python scripts/audit_ui_slop.py <path-to-ui-files-or-dir>
   ```
   Fix every `ERROR` (exit code `1`) and review every `WARN`.
2. Render the live surface and inspect **real screenshots** across primary viewport sizes (`<= 760px` height check), interactive states (hover, focus, empty, error, overflow), and reduced-motion/DPI scaling. Never sign off from code inspection alone.

## Gotchas

- **Polygonal waveforms & stepped canvas graphics:** Raw `lineTo` polylines or `<canvas>` `fillRect` rectangles read as 2000s utility chrome; smooth curves with Catmull-Rom / cubic Beziers or anti-aliased WGSL SDFs.
- **Below-the-fold primary controls:** Pushing transport controls, primary filters, or core actions past `760px` breaks single-glance operation on standard laptops (`1366×768` / `1280×800`).
- **Double-gamma shader washout:** Applying manual `pow(c, 1.0/2.2)` encoding before writing to an sRGB swapchain washes out dark surfaces and destroys OKLCH chroma targets; keep shader math strictly in Linear sRGB.
- **Over-decorating Operate surfaces:** Ambient gradients, heavy backdrop blurs, or springy idle motion on an Operate console hurt scannability and burn GPU budget; keep Operate crisp and save atmosphere for Experience surfaces.
