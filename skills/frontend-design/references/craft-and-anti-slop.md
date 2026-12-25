# Craft Rules, Anti-Slop Gate & Contemporary Archetypes

## 18 Deterministic Anti-Slop & Anti-2000s Rules

1. **No default AI purple-blue gradients:** Never default to `indigo`/`violet`/`purple` → `blue`/`cyan` hero blobs, mesh backgrounds, or button fills.
2. **No ALL-CAPS monospace eyebrows:** Never place tiny uppercase, wide-tracked monospace tags (`SYSTEM STATUS // V2`) above headings. Use normal-case humanist UI type with restrained contrast.
3. **No card-in-card nesting:** Never stack bordered/filled cards inside bordered/filled cards. Use at most one surface elevation shift or subtle hairline divider (`<= 1px` at low alpha) to group related controls.
4. **No thick left-border accent cards:** Never use `border-left: 3px–6px solid <accent>` callout or KPI cards. Express status with compact inline badges, quiet dot indicators, or subtle surface tint.
5. **No gaudy 3D/neon/glass icon badges:** Use matte, low-profile monochrome or restrained duotone icons (`1.5px–1.75px` consistent stroke weight), never glowing orbs or beveled skeuomorphic badges.
6. **No single-word headline gimmicks:** Ban empty AI marketing copy ("Seamless.", "Elevate.", "Reimagined.", "Next-Gen.") in favor of concrete, domain-accurate copy.
7. **No metadata dot or ASCII arrow soup:** Never chain status fragments with bullets (`v2.4 • Online • 12ms • GPU`) or ASCII arrows (`Draft -> Review -> Ship`) inside visible UI prose; use proper layout alignment, structured pills, or real SVG directional icons where flow actually exists.
8. **No dead neutral gray on tinted surfaces:** Avoid sterile `#121212`, `#1e1e1e`, or `#808080` on colored/atmospheric backgrounds; carry a quiet whisper of the surface hue (`C <= 0.022` dark, `C <= 0.016` light).
9. **No lazy monospace everywhere:** Restrict monospace strictly to code, identifiers, paths, hex values, and aligned numeric telemetry — never headings, descriptions, or navigation labels.
10. **Enforce `tabular-nums` on dynamic counters:** Every live timer, FPS counter, progress readout, price, or metric table must set `font-variant-numeric: tabular-nums` (or native fixed-advance numeric glyphs) so changing digits never jitter horizontally.
11. **No 2000s 2D `<canvas>` `fillRect` wireframes:** Never draw crisp-bar desktop meters, fake 3D bevels, or pixelated `fillRect` wireframes; use anti-aliased SVG, crisp CSS subpixel layout, or high-DPI GPU shaders.
12. **No jagged polylines on audio/data curves:** Smooth time-series, EQ, and waveform curves with Catmull-Rom / cubic splines or anti-aliased WGSL signed-distance fields.
13. **Above-the-fold completeness (`<= 760px`):** Primary identity, live state, and core controls must fit cleanly within `760px` height at default zoom; relegate advanced/rare options to progressive disclosure drawers or popovers.
14. **Input & placeholder `< 26 chars` clearance:** Keep placeholder text under 26 characters so it never clips in compact inputs, and always pair inputs with visible or accessible `<label>` elements.
15. **Exponential ease-out & reduced-motion:** Use exponential ease-out (`cubic-bezier(0.16, 1, 0.3, 1)` on web; `1 - exp(-k * dt)` in native tick loops) and honor `prefers-reduced-motion: reduce` / OS animation settings by snapping or crossfading gently.
16. **Dual APCA + WCAG 2.2 contrast gate:** Require both APCA (`|Lc| >= 75` body, `>= 60` large/secondary) and WCAG 2.2 (`>= 7.0:1` body, `>= 4.5:1` AA) before accepting any foreground/background token pair.
17. **Interactive honesty:** Every visible control must work cleanly; never ship dead links, fake live indicators, blocking `alert()`/`confirm()`/`prompt()` dialogs, or third-party placeholder image services (`unsplash`, `picsum`, `placeholder.com`).
18. **Chanel's subtraction rule:** Before declaring a screen finished, remove one redundant border, badge, shadow, or label from each region until nothing non-essential remains.

---

## 3 Contemporary Desktop & Media Archetypes

| Dimension | Spatial Atmospheric | Editorial Gallery | Tactile Titanium Minimal |
| :--- | :--- | :--- | :--- |
| **Best Surface Mode** | **Experience** (visualizers, widgets, media players) | **Editorial-Read** / **Persuade** (docs, showcases, catalogs) | **Operate** (monitors, IDEs, audio/video tools, launchers) |
| **Surface Physics** | Deep hue-whispered dark (`L = 0.145..0.160`, `C <= 0.022`), 1-LSB TPDF dither | Warm/cool paper (`L = 0.955..0.970`, `C <= 0.014`), crisp ink | Machined neutral-tinted slate (`C <= 0.016`), high-clarity micro-hairlines |
| **Typography** | Humanist sans + `tabular-nums` live timecode | Expressive serif/display headline + `60ch` body measure | Crisp UI sans + strict `tabular-nums` metric columns |
| **Iconography & Chrome** | Matte low-profile glyphs, borderless edge-light rim | Minimal hairline rules, zero heavy card chrome | Uniform `1.5px` matte icons, compact progressive drawers |
| **Motion & Pacing** | Continuous GPU spline/SDF shader, `120 Hz -> 0 Hz` idle suspend | Near-static; gentle exponential reveal on interaction only | Snappy `120–180ms` ease-out transitions, instant state feedback |
