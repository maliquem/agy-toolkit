# Native Desktop, WGSL Shader & Perceptual OKLCH Patterns

## 1. Perceptual OKLCH Extraction & Gamut Clamping

When deriving a palette from cover art, brand imagery, or a theme seed:

1. **Sample Filtering (remove mud and clipping):**
   Convert sampled sRGB pixels to Linear sRGB → Oklab → OKLCH `(L, C, H)` and discard:
   - Near-black shadow floor: `L < 0.08`
   - Near-white specular highlights: `L > 0.94`
   - Achromatic/muddy neutrals: `C < 0.02`
2. **Oklab Clustering:**
   Cluster surviving samples in **perceptual Oklab `(L, a, b)`** (weighted k-means++ or medoid clustering, `k = 4..6`) so Euclidean cluster distance matches human perception. Convert final centroids back to OKLCH `(L, C, H)`.
3. **Role Clamping Targets:**
   - **Dark Surface Base:** keep dominant hue `H`, clamp `L in [0.145, 0.160]` and `C <= 0.022` (elevated surface steps `+0.025..0.04` in `L`, `C <= 0.020`).
   - **Light Editorial Surface:** keep hue `H`, clamp `L in [0.955, 0.970]` and `C <= 0.014` (`C <= 0.016` maximum light ceiling).
   - **Primary Ink:** whisper of surface hue (`C <= 0.012`), `L >= 0.90` on dark or `L <= 0.22` on light; verify APCA `|Lc| >= 75` and WCAG `>= 7.0:1`.
   - **Focal Accent:** preserve extracted `H`, tune `L` and `C` so interactive text/icons pass APCA `|Lc| >= 60` and WCAG `>= 4.5:1` on target surfaces without neon clipping.
4. **Downward `C` Binary-Search Gamut Mapping:**
   Never clip individual R/G/B channels (which shifts hue and lightness). Fix `(L, H)` and binary-search chroma `c in [0.0, C_target]` over 16 iterations until `oklch_to_linear_srgb(L, c, H)` has every channel inside `[0.0, 1.0]`:
   ```rust
   fn clamp_chroma_to_srgb(l: f32, target_c: f32, h_rad: f32) -> [f32; 3] {
       let in_gamut = |rgb: [f32; 3]| rgb.iter().all(|&v| (0.0..=1.0).contains(&v));
       let direct = oklch_to_linear_srgb(l, target_c, h_rad);
       if in_gamut(direct) { return direct; }
       let (mut lo, mut hi) = (0.0_f32, target_c);
       for _ in 0..16 {
           let mid = 0.5 * (lo + hi);
           if in_gamut(oklch_to_linear_srgb(l, mid, h_rad)) { lo = mid; } else { hi = mid; }
       }
       oklch_to_linear_srgb(l, lo, h_rad)
   }
   ```

---

## 2. Native Rust/C++ Desktop UI & WGSL Shader Invariants

### sRGB Swapchain Linearity & 1-LSB TPDF Dither
- Create the swapchain / render target with an sRGB format (`wgpu::TextureFormat::Bgra8UnormSrgb` or `Rgba8UnormSrgb`; Direct2D/DXGI sRGB pipeline).
- Perform **all** OKLCH conversion, alpha compositing, bloom/glow falloff, and anti-aliasing in **Linear sRGB** inside WGSL. Never apply manual `pow(rgb, 1.0 / 2.2)` encoding before outputting to an sRGB swapchain (causes double-gamma washout on dark bases).
- Add **1-LSB Triangular Probability Density Function (TPDF) dither** in exact IEC 61966-2-1 sRGB space before 8-bit quantization (piecewise linear toe `c <= 0.0031308` avoids the `~1.8×` `pow(c, 1/2.2)` error at dark base `L = 0.145` and guards `pow(0.0, y)` hazards), wrapping `frame_index % 64u` so `f32` precision never degrades over long uptimes:
  ```wgsl
  fn ign(pos: vec2<f32>) -> f32 {
      return fract(52.9829189 * fract(dot(pos, vec2<f32>(0.06711056, 0.00583715))));
  }
  fn linear_to_srgb_ch(c: f32) -> f32 {
      let clamped = max(c, 0.0);
      return select(1.055 * pow(clamped, 1.0 / 2.4) - 0.055, 12.92 * clamped, clamped <= 0.0031308);
  }
  fn srgb_to_linear_ch(c: f32) -> f32 {
      let clamped = max(c, 0.0);
      return select(pow((clamped + 0.055) / 1.055, 2.4), clamped / 12.92, clamped <= 0.04045);
  }
  fn dither_tpdf_srgb(linear_rgb: vec3<f32>, frag_xy: vec2<f32>, frame_index: u32) -> vec3<f32> {
      let seed = f32(frame_index % 64u);
      let r1 = ign(frag_xy + vec2<f32>(seed * 17.0, seed * 31.0));
      let r2 = ign(frag_xy + vec2<f32>(seed * 47.0 + 3.1, seed * 13.0 + 7.7));
      let srgb = vec3<f32>(
          linear_to_srgb_ch(linear_rgb.r),
          linear_to_srgb_ch(linear_rgb.g),
          linear_to_srgb_ch(linear_rgb.b),
      );
      let d = clamp(srgb + (r1 - r2) / 255.0, vec3<f32>(0.0), vec3<f32>(1.0));
      return vec3<f32>(srgb_to_linear_ch(d.r), srgb_to_linear_ch(d.g), srgb_to_linear_ch(d.b));
  }
  ```

### Lock-Free Telemetry Pipeline
- Keep the render thread wait-free: share uniforms/FFT bands through a **lock-free triple buffer** (`triple_buffer` or atomic slot swap) using `#[repr(C, align(16))]` POD structs matching WGSL `std140`/`std430` layout (`bytemuck::Pod + Zeroable`).
- Never hold a `Mutex` across `queue.write_buffer` or `surface.get_current_texture()`.

### OS Windowing & Magnetic Monitor Clamping
- **Windows 11 (`Win32`):**
  - Floating widgets/HUDs use `WS_EX_TOOLWINDOW` (omits taskbar clutter) and `WS_EX_NOACTIVATE` for passive overlays.
  - On move/resize/DPI change (`WM_MOVING`, `WM_WINDOWPOSCHANGING`, `WM_DPICHANGED`), query `MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)` + `GetMonitorInfoW` (`rcWork`) and clamp + magnetically snap edges within `12px * dpi_scale` so widgets never clip off-screen or trap under the taskbar.
  - Toggle click-through dynamically via `SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_TRANSPARENT | WS_EX_LAYERED)` when locked/pass-through mode is active.
- **Linux (`Wayland` & `X11`):**
  - On wlroots compositors (Sway, Hyprland, River), bind `zwlr_layer_shell_v1` (`layer::Overlay` or `Top`, explicit anchors/margins, `exclusive_zone = 0`, `KeyboardInteractivity::OnDemand`).
  - On GNOME Mutter (no `wlr-layer-shell`) or X11, fall back cleanly to `xdg_toplevel` or X11 `_NET_WM_WINDOW_TYPE_UTILITY` / `_NET_WM_STATE_ABOVE` with work-area bounds clamping.

### Adaptive Frame Pacing (`120/144 Hz -> 0 Hz`)
- **Active interaction / rapid transition (`120–144 Hz`):** drive native display refresh while dragging, resizing, scrolling, or running high-delta animations.
- **Gentle ambient / audio decay (`30 Hz`):** step down when user input stops and only smooth energy/tail decay remains.
- **Low-delta background telemetry (`15 Hz`):** step down for slow clocks, CPU/RAM gauges, or idle progress ticks.
- **Static idle (`0 Hz`):** suspend redraws completely (`ControlFlow::Wait` / OS event wait) once animation deltas converge below subpixel threshold (`< 0.001`), waking immediately on pointer, keyboard, IPC, or theme change events.
