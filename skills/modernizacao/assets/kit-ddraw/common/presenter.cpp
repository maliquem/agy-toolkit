#include "presenter.h"

#include "runtime_util.h"

#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <memory>
#include <utility>

namespace mod {
namespace {

using Microsoft::WRL::ComPtr;

constexpr int kTexW = 864, kTexH = 480;

struct Constants {
    float srcOrigin[2], srcSize[2];   // visible part of the picture, in texture coordinates
    float texSize[2];
    float scanlines, mask;
    float bloom, sharpness, curvature, brightness;
    int crt, nearest;
    float pitchX, pitchY;             // of the color dots, in points of the window
    float light, contrast, saturation, gamma;
    float warmth;
    int textures, window;             // LayerFilter; textures + 8: the scenery has a picture of its own
    int sharpen;
    float ink[4];                     // color of a text
};

// The CRT code follows Timothy Lottes' public-domain CRT shader.
constexpr char kShader[] = R"HLSL(
cbuffer C : register(b0) {
    float2 uOrigin, uSize, uTex;
    float uScanlines, uMask, uBloom, uSharpness, uCurvature, uBrightness;
    int uCrt, uNearest;
    float2 uPitch;
    float uLight, uContrast, uSaturation, uGamma;
    float uWarmth;
    int uTextures, uWindow, uSharpen;
    float4 uInk;
};
Texture2D uImage : register(t0);
Texture2D uWords : register(t1);
SamplerState uLinear : register(s0);
SamplerState uPoint : register(s1);

struct V { float4 pos : SV_Position; float2 uv : TEXCOORD0; };

V VSMain(uint id : SV_VertexID) {
    V o;
    float2 p = float2(id == 1 ? 3.0 : -1.0, id == 2 ? -3.0 : 1.0);
    o.pos = float4(p, 0.0, 1.0);
    o.uv = float2((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5);
    return o;
}

// The sides of a 4:3 picture: the picture itself, enlarged, out of focus and dark.
float4 PSSides(V i) : SV_Target {
    float2 uv = uOrigin + uSize * i.uv;
    float3 c = 0;
    [unroll] for (int y = -2; y <= 2; y++)
        [unroll] for (int x = -2; x <= 2; x++)
            c += uImage.SampleLevel(uLinear, clamp(uv + float2(x, y) * 12.0 / uTex, uOrigin + 8.0 / uTex, uOrigin + uSize - 8.0 / uTex), 4.0).rgb;
    return float4(c / 25.0 * 0.35, 1.0);
}

// Smaller than its points on most screens: four samples inside each pixel of the window.
float4 PSLayer(V i) : SV_Target {
    float2 uv = uOrigin + uSize * i.uv, d = fwidth(uv) * 0.25;
    float4 c = uImage.SampleLevel(uLinear, uv + d, 0.0) + uImage.SampleLevel(uLinear, uv - d, 0.0) +
               uImage.SampleLevel(uLinear, uv + float2(d.x, -d.y), 0.0) + uImage.SampleLevel(uLinear, uv + float2(-d.x, d.y), 0.0);
    return float4(c.rgb / max(c.a, 0.001), c.a * 0.25);
}

float4 PSMenu(V i) : SV_Target { return uImage.SampleLevel(uPoint, i.uv, 0.0); }

Texture2D<uint> uHidden : register(t4);
float4 PSText(V i) : SV_Target { // here uOrigin is the corner of the picture in the window, and uSize its points for each one of the window
    if (uHidden.Load(int3((i.pos.xy - uOrigin) * uSize, 0)) != 0) discard;
    return uImage.SampleLevel(uPoint, i.uv, 0.0) * uInk;
}

float3 ToLinear(float3 c) { return c <= 0.04045 ? c / 12.92 : pow(max((c + 0.055) / 1.055, 0.0), 2.4); }
float3 ToSrgb(float3 c) { c = max(c, 0.0); return c < 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1.0 / 2.4) - 0.055; }
float Gaus(float p, float s) { return exp2(s * p * p); }

float3 Fetch(float2 texel) {
    float2 uv = (floor(texel) + 0.5) / uTex;
    if (any(uv < uOrigin) || any(uv > uOrigin + uSize)) return 0.0;
    return ToLinear(uImage.SampleLevel(uPoint, uv, 0.0).rgb);
}

float3 Horizontal(float2 texel, float row, float scale) {
    float d = 0.5 - frac(texel.x);
    float3 sum = 0.0;
    float total = 0.0;
    [unroll] for (int x = -2; x <= 2; x++) {
        float w = Gaus(d + x, scale);
        sum += Fetch(texel + float2(x, row)) * w;
        total += w;
    }
    return sum / total;
}

// How much of the point of the window that starts at x lies in stripes of this width, one every `pitch` points.
float3 Before(float3 x, float width, float pitch) { return floor(x / pitch) * width + min(x - floor(x / pitch) * pitch, width); }
float3 Cover(float3 x, float width, float pitch) { return saturate(Before(x + 1.0, width, pitch) - Before(x, width, pitch)); }

// Red, green and blue stripes; on a TV every other row of dots is half a pitch aside. They keep their size on the picture.
float3 Mask(float2 p) {
    float3 stripe = uPitch.x * float3(0.0, 1.0, 2.0) / 3.0;
    float x = fmod(p.x, uPitch.x);
    float3 c = Cover(x - stripe, uPitch.x / 3.0, uPitch.x);
    if (uCrt != 2) c = lerp(c, Cover(x + uPitch.x * 0.5 - stripe, uPitch.x / 3.0, uPitch.x), Cover(fmod(p.y, uPitch.y) - uPitch.y * 0.5, uPitch.y * 0.5, uPitch.y).x);
    return lerp(1.0 - uMask * 0.6, 1.0 + uMask * 1.2, c);
}

float4 PSPicture(V i) : SV_Target {
    if (uCrt == 0 && uNearest) return float4(uImage.SampleLevel(uPoint, uOrigin + uSize * i.uv, 0.0).rgb, 1.0);
    if (uCrt == 0) { // sharp pixels: only the edge between two of them is blended, at any scale
        float2 texel = (uOrigin + uSize * i.uv) * uTex, fw = max(fwidth(texel), 1e-4), t = texel - 0.5;
        float2 snapped = floor(t) + 0.5 + saturate((frac(t) - 0.5) / fw + 0.5);
        return float4(uImage.SampleLevel(uLinear, clamp(snapped / uTex, uOrigin + 0.5 / uTex, uOrigin + uSize - 0.5 / uTex), 0.0).rgb, 1.0);
    }
    float2 p = i.uv * 2.0 - 1.0;
    p *= float2(1.0 + p.y * p.y * uCurvature * 0.5, 1.0 + p.x * p.x * uCurvature);
    p = p * 0.5 + 0.5;
    if (any(p < 0.0) || any(p > 1.0)) return float4(0.0, 0.0, 0.0, 1.0);
    float2 texel = (uOrigin + uSize * p) * uTex;
    float d = 0.5 - frac(texel.y), hard = uScanlines <= 0.35 ? -8.0 : lerp(-8.0, -14.0, (uScanlines - 0.35) / 0.65);
    float3 mid = Horizontal(texel, 0.0, -uSharpness);
    float lines = saturate(uScanlines / 0.35);
    float3 beam = Horizontal(texel, -1.0, -uSharpness) * Gaus(d - 1.0, hard) + mid * Gaus(d, hard) + Horizontal(texel, 1.0, -uSharpness) * Gaus(d + 1.0, hard);
    float3 c = lerp(mid, beam, lines);
    float3 wide = Horizontal(texel, -1.0, -1.5) * Gaus(d - 1.0, -2.0) + Horizontal(texel, 0.0, -1.5) * Gaus(d, -2.0) + Horizontal(texel, 1.0, -1.5) * Gaus(d + 1.0, -2.0);
    c += wide / (Gaus(d - 1.0, -2.0) + Gaus(d, -2.0) + Gaus(d + 1.0, -2.0)) * uBloom;
    float3 dots = Mask(floor(i.pos.xy)) * uBrightness;
    c = saturate(ToSrgb(c * dots));
    float4 words = uWords.SampleLevel(uLinear, p, 0.0); // the sharp letters, behind the same lines and dots
    float3 ink = ToLinear(words.rgb / max(words.a, 0.001)) * lerp(1.0, Gaus(d - 1.0, hard) + Gaus(d, hard) + Gaus(d + 1.0, hard), lines) * dots;
    return float4(lerp(c, saturate(ToSrgb(ink)), words.a), 1.0);
}

float4 PSColor(V i) : SV_Target {
    const float3 eye = float3(0.299, 0.587, 0.114);
    float3 c = uImage.Load(int3(i.pos.xy, 0)).rgb, warm = float3(1.0 + 0.2 * uWarmth, 1.0, 1.0 - 0.2 * uWarmth);
    c = (c * uLight * warm / dot(warm, eye) - 0.5) * uContrast + 0.5;
    c = lerp(dot(c, eye), c, uSaturation);
    return float4(pow(saturate(c), 1.0 / uGamma), 1.0);
}

// For a screen in HDR: light itself, where 1 is 80 candelas per square meter. uInk.x: the white of the game.
float4 PSLight(V i) : SV_Target { return float4(ToLinear(uImage.Load(int3(i.pos.xy, 0)).rgb) * uInk.x, 1.0); }

// Everything below is only compiled when a filter of a layer is turned on: without one, the picture is drawn by the code above, as always.
#ifdef LAYERS
Texture2D<uint> uOwner : register(t2);
Texture2D uScenery : register(t3);

float4 Cubic(float x) { // Catmull-Rom: the weights of the four points around
    float x2 = x * x, x3 = x2 * x;
    return float4(-0.5 * x3 + x2 - 0.5 * x, 1.5 * x3 - 2.5 * x2 + 1.0, -1.5 * x3 + 2.0 * x2 + 0.5 * x, 0.5 * x3 - 0.5 * x2);
}

// AMD FidelityFX Super Resolution 1.0 (EASU here, RCAS in PSSharpen). Copyright (c) 2021 Advanced Micro Devices, Inc. MIT: see LICENSE-FSR1.txt.
void EasuTap(inout float3 sum, inout float total, float2 off, float2 dir, float2 len, float lob, float clp, float3 c) {
    float2 v = float2(dot(off, dir), dot(off, float2(-dir.y, dir.x))) * len;
    float d2 = min(dot(v, v), clp), b = 0.4 * d2 - 1.0, a = lob * d2 - 1.0, w = (1.5625 * b * b - 0.5625) * a * a;
    sum += c * w;
    total += w;
}
void EasuSet(inout float2 dir, inout float len, float w, float a, float b, float c, float d, float e) {
    float2 diff = float2(d - b, e - a), most = float2(max(abs(d - c), abs(c - b)), max(abs(e - c), abs(c - a))), l = saturate(abs(diff) / max(most, 1e-6));
    dir += diff * w;
    len += dot(l, l) * w;
}
float Luma(float3 c) { return c.b * 0.5 + c.r * 0.5 + c.g; }

// c: the 4x4 points around, from (-1, -1); the corners are not used.
float3 Easu(float3 c[16], float2 p) {
    float2 dir = 0.0;
    float len = 0.0;
    EasuSet(dir, len, (1.0 - p.x) * (1.0 - p.y), Luma(c[1]), Luma(c[4]), Luma(c[5]), Luma(c[6]), Luma(c[9]));
    EasuSet(dir, len, p.x * (1.0 - p.y), Luma(c[2]), Luma(c[5]), Luma(c[6]), Luma(c[7]), Luma(c[10]));
    EasuSet(dir, len, (1.0 - p.x) * p.y, Luma(c[5]), Luma(c[8]), Luma(c[9]), Luma(c[10]), Luma(c[13]));
    EasuSet(dir, len, p.x * p.y, Luma(c[6]), Luma(c[9]), Luma(c[10]), Luma(c[11]), Luma(c[14]));
    float square = dot(dir, dir);
    dir = square < 1.0 / 32768.0 ? float2(1.0, 0.0) : dir / sqrt(square);
    len *= 0.5;
    len *= len;
    float stretch = 1.0 / max(abs(dir.x), abs(dir.y)), lob = 0.5 - 0.29 * len, total = 0.0;
    float2 size = float2(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
    float3 sum = 0.0;
    [unroll] for (int i = 0; i < 16; i++)
        if (i != 0 && i != 3 && i != 12 && i != 15) EasuTap(sum, total, float2(i % 4 - 1, i / 4 - 1) - p, dir, size, lob, 1.0 / lob, c[i]);
    return sum / total;
}

// One layer, enlarged its own way. how: LayerFilter. only: in the place of a point of another owner, the one that is there.
float3 Enlarge(Texture2D from, float2 texel, float2 fw, int how, uint only) {
    int2 lo = int2(round(uOrigin * uTex)), hi = int2(round((uOrigin + uSize) * uTex)) - 1;
    float3 here = from.Load(int3(clamp(int2(floor(texel)), lo, hi), 0)).rgb;
    if (how == 1) return here;
    float2 t = texel - 0.5, f = frac(t);
    int2 at = int2(floor(t));
    if (how == 2) f = saturate((f - 0.5) / fw + 0.5);
    float4 wx = how == 3 ? Cubic(f.x) : float4(0.0, 1.0 - f.x, f.x, 0.0), wy = how == 3 ? Cubic(f.y) : float4(0.0, 1.0 - f.y, f.y, 0.0);
    float3 c[16], sum = 0.0;
    [unroll] for (int i = 0; i < 16; i++) {
        int3 p = int3(clamp(at + int2(i % 4 - 1, i / 4 - 1), lo, hi), 0);
        c[i] = only != 0 && uOwner.Load(p) != only ? here : from.Load(p).rgb;
        sum += c[i] * wx[i % 4] * wy[i / 4];
    }
    [branch] if (how == 4) sum = Easu(c, f);
    return clamp(sum, min(min(c[5], c[6]), min(c[9], c[10])), max(max(c[5], c[6]), max(c[9], c[10]))); // no halos
}

float4 PSLayers(V i) : SV_Target { // alpha: what PSSharpen has to sharpen, and with whom. 1 scenery, 0.5 windows
    float2 at = (uOrigin + uSize * i.uv) * uTex, fw = max(fwidth(at), 1e-4); // before any branch, and so is the plain picture: the
    float4 c = float4(PSPicture(i).rgb, 0.0);                                // difference between neighbors is lost in one
    uint owner = uOwner.Load(int3(floor(at), 0));
    [branch] if (owner == 1 && uTextures > 0) {
        int how = uTextures & 7;
        [branch] if (uTextures > 8) c.rgb = Enlarge(uScenery, at, fw, how, 0); // nothing over it: no other owner in it
        else c.rgb = Enlarge(uImage, at, fw, how, 1);
        c.a = how == 4 ? 1.0 : 0.0;
    } else [branch] if (owner == 2 && uWindow > 0) c = float4(Enlarge(uImage, at, fw, uWindow, 2), uWindow == 4 ? 0.5 : 0.0);
    return uSharpen ? c : float4(c.rgb, 1.0);
}

float3 Near(int2 p, float4 own) { float4 c = uImage.Load(int3(p, 0)); return abs(c.a - own.a) < 0.2 ? c.rgb : own.rgb; }
float4 PSSharpen(V i) : SV_Target { // RCAS
    int2 p = int2(i.pos.xy);
    float4 own = uImage.Load(int3(p, 0));
    if (own.a < 0.2) return float4(own.rgb, 1.0);
    float3 e = own.rgb, b = Near(p - int2(0, 1), own), d = Near(p - int2(1, 0), own), f = Near(p + int2(1, 0), own), h = Near(p + int2(0, 1), own);
    float3 least = min(min(b, d), min(f, h)), most = max(max(b, d), max(f, h));
    float3 lobes = max(-min(least, e) / max(4.0 * most, 1e-5), (1.0 - max(most, e)) / min(4.0 * least - 4.0, -1e-5));
    float lobe = max(-0.1875, min(max(lobes.r, max(lobes.g, lobes.b)), 0.0)) * 0.8705506; // 0.2 stops
    return float4(saturate((lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0)), 1.0);
}
#endif
)HLSL";

} // namespace

struct Canvas { // somewhere to draw that is drawn again later
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<ID3D11RenderTargetView> target;
    ComPtr<ID3D11ShaderResourceView> view;
    int w = 0, h = 0;
    bool fit(ID3D11Device* device, int width, int height) {
        if (view && w == width && h == height) return true;
        *this = {};
        const CD3D11_TEXTURE2D_DESC td(DXGI_FORMAT_B8G8R8A8_UNORM, static_cast<UINT>(width), static_cast<UINT>(height), 1, 1, D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE);
        w = width;
        h = height;
        return SUCCEEDED(device->CreateTexture2D(&td, nullptr, &texture)) && SUCCEEDED(device->CreateRenderTargetView(texture.Get(), nullptr, &target)) &&
               SUCCEEDED(device->CreateShaderResourceView(texture.Get(), nullptr, &view));
    }
};

struct Presenter::Gpu {
    Canvas words, scene, layers, ready; // the sharp letters for the old TV; the picture before the color correction; what FSR 1 enlarged, before PSSharpen; the finished picture, when the screen gets it in HDR
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> ctx;
    ComPtr<IDXGISwapChain1> swap;
    ComPtr<ID3D11Texture2D> target, image, menu, layer, owner, scenery, hidden;
    ComPtr<ID3D11RenderTargetView> targetView;
    ComPtr<ID3D11ShaderResourceView> imageView, menuView, layerView, ownerView, sceneryView, hiddenView;
    ComPtr<ID3D11VertexShader> vs;
    ComPtr<ID3D11PixelShader> picture, sides, menuPs, textPs, layerPs, color, light, layersPs, sharpen;
    ComPtr<ID3D11Buffer> constants;
    ComPtr<ID3D11SamplerState> linear, point;
    ComPtr<ID3D11BlendState> alpha;
    std::vector<hd::Overlay> texts;
    unsigned number = 0;
};

Placement place_picture(int frameW, int outW, int outH, bool whole) {
    Placement p;
    if (outW <= 0 || outH <= 0) return p;
    if (const int k = whole ? std::min(outW / 640, outH / 480) : 0) { // a window smaller than the picture: as usual
        const int w = std::min(std::max(640, frameW), outW / k);
        p.srcW = static_cast<float>(w);
        p.srcX = static_cast<float>((frameW - w) / 2);
        p.w = static_cast<float>(w * k);
        p.h = static_cast<float>(480 * k);
        p.x = std::floor((outW - p.w) / 2);
        p.y = std::floor((outH - p.h) / 2);
        return p;
    }
    p.srcW = std::clamp(480.0f * outW / outH, 640.0f, static_cast<float>(std::max(640, frameW)));
    p.srcX = (frameW - p.srcW) / 2;
    const float scale = std::min(outW / p.srcW, outH / 480.0f);
    p.w = std::round(p.srcW * scale);
    p.h = std::round(480.0f * scale);
    p.x = std::floor((outW - p.w) / 2);
    p.y = std::floor((outH - p.h) / 2);
    return p;
}

SIZE film_size(int w, int h, float aspect) {
    const int tall = h < 240 ? 480 : h;
    const SIZE s{std::max<LONG>(w, std::lround(tall * aspect)), std::max<LONG>(tall, std::lround(w / aspect))};
    return s;
}

POINT to_picture(const Placement& p, int x, int y) { // from the middle of the window's point
    return {static_cast<LONG>(std::floor((x + 0.5f - p.x) / p.w * p.srcW + p.srcX)), static_cast<LONG>(std::floor((y + 0.5f - p.y) / p.h * 480))};
}

bool Presenter::init(HWND hwnd, int w, int h) {
    if (m_gpu) { // a window has one swap chain at a time, and the context keeps the last one while a photo is still being written
        const ComPtr<ID3D11DeviceContext> old = m_gpu->ctx;
        old->ClearState();
        delete std::exchange(m_gpu, nullptr);
        old->Flush();                                    // only now it is really gone
    }
    auto gpu = std::make_unique<Gpu>();
    m_hwnd = hwnd;
    m_outW = w;
    m_outH = h;
    m_wanted = true;
    m_lost = false;
    m_nextTry = GetTickCount64() + 1000;
    ++m_failures;                                       // until the end of this
    HRESULT hr = E_FAIL;
    for (const D3D_DRIVER_TYPE type : {D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP}) {
        hr = D3D11CreateDevice(nullptr, type, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &gpu->device, nullptr, &gpu->ctx);
        if (SUCCEEDED(hr)) break;
    }
    const auto fail = [](const char* what, HRESULT code) {
        RuntimeLogger::instance().logf("Direct3D 11: %s failed (0x%08lX)", what, static_cast<unsigned long>(code));
        return false;
    };
    if (FAILED(hr)) return fail("device", hr);

    ComPtr<ID3DBlob> code, error;
    const auto compile = [&](const char* entry, const char* model) {
        code.Reset();
        hr = D3DCompile(kShader, sizeof(kShader) - 1, "mod", nullptr, nullptr, entry, model, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code, &error);
        if (FAILED(hr) && error) RuntimeLogger::instance().logf("%s", static_cast<const char*>(error->GetBufferPointer()));
        return SUCCEEDED(hr);
    };
    if (!compile("VSMain", "vs_4_0") || FAILED(hr = gpu->device->CreateVertexShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &gpu->vs))) return fail("vertex shader", hr);
    for (const auto& [entry, ps] : {std::pair{"PSPicture", gpu->picture.GetAddressOf()}, std::pair{"PSSides", gpu->sides.GetAddressOf()}, std::pair{"PSMenu", gpu->menuPs.GetAddressOf()}, std::pair{"PSText", gpu->textPs.GetAddressOf()}, std::pair{"PSLayer", gpu->layerPs.GetAddressOf()}, std::pair{"PSColor", gpu->color.GetAddressOf()}, std::pair{"PSLight", gpu->light.GetAddressOf()}}) {
        if (!compile(entry, "ps_4_0") || FAILED(hr = gpu->device->CreatePixelShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, ps))) return fail(entry, hr);
    }

    CD3D11_BUFFER_DESC cb(sizeof(Constants), D3D11_BIND_CONSTANT_BUFFER);
    CD3D11_TEXTURE2D_DESC td(DXGI_FORMAT_B8G8R8A8_UNORM, kTexW, kTexH, 1, 0, D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET);
    td.MiscFlags = D3D11_RESOURCE_MISC_GENERATE_MIPS;
    CD3D11_SAMPLER_DESC sd(D3D11_DEFAULT);
    CD3D11_BLEND_DESC bd(D3D11_DEFAULT);
    auto& rt = bd.RenderTarget[0];
    rt.BlendEnable = TRUE;
    rt.SrcBlend = D3D11_BLEND_SRC_ALPHA;
    rt.DestBlend = rt.DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
    if (FAILED(hr = gpu->device->CreateBuffer(&cb, nullptr, &gpu->constants)) || FAILED(hr = gpu->device->CreateTexture2D(&td, nullptr, &gpu->image)) ||
        FAILED(hr = gpu->device->CreateShaderResourceView(gpu->image.Get(), nullptr, &gpu->imageView)) ||
        FAILED(hr = gpu->device->CreateSamplerState(&sd, &gpu->linear)) || FAILED(hr = gpu->device->CreateBlendState(&bd, &gpu->alpha))) return fail("resources", hr);
    sd.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
    if (FAILED(hr = gpu->device->CreateSamplerState(&sd, &gpu->point))) return fail("sampler", hr);

    if (hwnd) {
        ComPtr<IDXGIDevice1> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        ComPtr<IDXGIFactory2> factory;
        gpu->device.As(&dxgi);
        if (!dxgi || FAILED(hr = dxgi->GetAdapter(&adapter)) || FAILED(hr = adapter->GetParent(IID_PPV_ARGS(&factory)))) return fail("factory", hr);
        dxgi->SetMaximumFrameLatency(1);
        DXGI_SWAP_CHAIN_DESC1 sc{};
        sc.Width = static_cast<UINT>(w);
        sc.Height = static_cast<UINT>(h);
        sc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        sc.SampleDesc.Count = 1;
        sc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        sc.BufferCount = 2;
        sc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        if (FAILED(factory->CreateSwapChainForHwnd(gpu->device.Get(), hwnd, &sc, nullptr, nullptr, &gpu->swap))) {
            sc.SwapEffect = DXGI_SWAP_EFFECT_DISCARD; // before Windows 10
            sc.BufferCount = 1;
            if (FAILED(hr = factory->CreateSwapChainForHwnd(gpu->device.Get(), hwnd, &sc, nullptr, nullptr, &gpu->swap))) return fail("swap chain", hr);
        }
        factory->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER);
    }
    static unsigned made = 0;
    gpu->number = ++made;
    m_gpu = gpu.release();
    if (!m_bgra.empty()) m_gpu->ctx->UpdateSubresource(m_gpu->image.Get(), 0, nullptr, m_bgra.data(), kTexW * 4, 0);
    if (m_layer) set_layer(m_layer, m_layerW, m_layerH, {0, 0, m_layerW, m_layerH});
    if (m_menu) set_menu(m_menu, m_menuRect.left, m_menuRect.top, m_menuRect.right - m_menuRect.left, m_menuRect.bottom - m_menuRect.top);
    if (!create_target()) return fail("target", E_FAIL);
    m_failures = 0;
    return true;
}

bool Presenter::flips() const {
    DXGI_SWAP_CHAIN_DESC1 sc{};
    return m_gpu && m_gpu->swap && SUCCEEDED(m_gpu->swap->GetDesc1(&sc)) && sc.SwapEffect == DXGI_SWAP_EFFECT_FLIP_DISCARD;
}

bool Presenter::lost() const { return m_lost || (m_gpu && FAILED(m_gpu->device->GetDeviceRemovedReason())); }

bool Presenter::may_remake() {
    if (!m_window || GetCurrentThreadId() == GetWindowThreadProcessId(m_window, nullptr)) return true;
    if (!m_asked) m_asked = PostMessageW(m_window, m_message, 0, 0);
    return false;
}

void Presenter::remake() {
    m_asked = false;
    if (ready()) draw();
}

bool Presenter::ready() {
    const bool gone = lost();
    if (m_gpu && m_gpu->targetView && !gone) return true;
    if (!m_wanted || GetTickCount64() < m_nextTry || !may_remake()) return false;
    RuntimeLogger::instance().logf("Direct3D 11: new device (the last one %s)", gone ? "was lost" : "failed");
    return init(m_hwnd, m_outW, m_outH);
}

bool hdr_on(HWND hwnd) {
    const HMONITOR here = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    ComPtr<IDXGIFactory1> factory;                       // a new one: the others go on with what was true when they were made
    ComPtr<IDXGIAdapter1> adapter;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;
    for (UINT a = 0; SUCCEEDED(factory->EnumAdapters1(a, &adapter)); ++a) {
        ComPtr<IDXGIOutput> output;
        for (UINT o = 0; SUCCEEDED(adapter->EnumOutputs(o, &output)); ++o) {
            ComPtr<IDXGIOutput6> known;                  // none before Windows 10
            DXGI_OUTPUT_DESC1 desc{};
            if (SUCCEEDED(output.As(&known)) && SUCCEEDED(known->GetDesc1(&desc)) && desc.Monitor == here) return desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
        }
    }
    return false;
}

bool Presenter::create_target() {
    const bool want = m_cfg.hdr && m_hdrScreen;
    if (!lost() && set_target(want)) return true;
    if (!want || lost()) return false;                   // a lost card says nothing of the window: ready() asks for another
    RuntimeLogger::instance().logf("Direct3D 11: no HDR on this window");
    m_hdrScreen = false;
    return set_target(false);
}

bool Presenter::set_target(bool hdr) {
    auto& g = *m_gpu;
    const bool was = std::exchange(m_hdr, hdr);
    const DXGI_FORMAT format = hdr ? DXGI_FORMAT_R16G16B16A16_FLOAT : DXGI_FORMAT_B8G8R8A8_UNORM;
    g.targetView.Reset();
    g.target.Reset();
    if (hdr && !g.ready.fit(g.device.Get(), m_outW, m_outH)) return false;
    if (g.swap) {
        g.ctx->ClearState();
        if (FAILED(g.swap->ResizeBuffers(0, static_cast<UINT>(m_outW), static_cast<UINT>(m_outH), format, 0))) return false;
        if (ComPtr<IDXGISwapChain3> colors; hdr || was) {
            if ((FAILED(g.swap.As(&colors)) || FAILED(colors->SetColorSpace1(hdr ? DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709 : DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709))) && hdr) return false;
        }
        g.swap->GetBuffer(0, IID_PPV_ARGS(&g.target));
    } else {
        const CD3D11_TEXTURE2D_DESC td(format, static_cast<UINT>(m_outW), static_cast<UINT>(m_outH), 1, 1, D3D11_BIND_RENDER_TARGET);
        g.device->CreateTexture2D(&td, nullptr, &g.target);
    }
    if (hdr != was) RuntimeLogger::instance().logf("HDR output: %s", hdr ? "on" : "off");
    return g.target && SUCCEEDED(g.device->CreateRenderTargetView(g.target.Get(), nullptr, &g.targetView));
}

void Presenter::resize(int w, int h) {
    if (w <= 0 || h <= 0 || (w == m_outW && h == m_outH)) return;
    m_outW = w;
    m_outH = h;
    if (m_gpu) create_target();
    draw();
}

void Presenter::submit(const uint32_t* bgra, int w, std::vector<hd::Overlay> texts, const uint8_t* hidden, bool show) {
    if (w > kTexW || !ready()) return;
    m_gpu->texts = std::move(texts);
    auto& g = *m_gpu;
    const CD3D11_TEXTURE2D_DESC td(DXGI_FORMAT_R8_UINT, kTexW, kTexH, 1, 1);
    m_hidden = hidden && (g.hiddenView || (SUCCEEDED(g.device->CreateTexture2D(&td, nullptr, &g.hidden)) && SUCCEEDED(g.device->CreateShaderResourceView(g.hidden.Get(), nullptr, &g.hiddenView))));
    if (m_hidden) {
        const D3D11_BOX all{0, 0, 0, static_cast<UINT>(w), kTexH, 1};
        g.ctx->UpdateSubresource(g.hidden.Get(), 0, &all, hidden, w, 0);
    }
    m_layerOn = std::exchange(m_layerNew, false);
    m_ownersOn = std::exchange(m_ownersNew, false) && m_ownersW == w;
    m_frameW = w;
    m_bgra.resize(kTexW * kTexH);
    for (int y = 0; y < kTexH; ++y) std::copy_n(bgra + y * w, w, m_bgra.data() + y * kTexW);
    const D3D11_BOX box{0, 0, 0, static_cast<UINT>(w), kTexH, 1};
    m_gpu->ctx->UpdateSubresource(m_gpu->image.Get(), 0, &box, m_bgra.data(), kTexW * 4, 0);
    if (show) draw();
}

void Presenter::set_layer(const uint32_t* bgra, int w, int h, const RECT& dirty) {
    m_layerNew = true;
    const bool same = w == m_layerW && h == m_layerH;
    m_layer = bgra;                                      // before anything fails: init() reads it, and the last one may be gone
    m_layerW = w;
    m_layerH = h;
    if (!m_gpu) return;
    auto& g = *m_gpu;
    RECT part = dirty;
    if (!g.layerView || !same) {
        g.layerView.Reset();
        g.layer.Reset();
        const CD3D11_TEXTURE2D_DESC td(DXGI_FORMAT_B8G8R8A8_UNORM, static_cast<UINT>(w), static_cast<UINT>(h), 1, 1);
        if (FAILED(g.device->CreateTexture2D(&td, nullptr, &g.layer)) || FAILED(g.device->CreateShaderResourceView(g.layer.Get(), nullptr, &g.layerView))) return;
        part = {0, 0, w, h};
    }
    if (part.right <= part.left) return;
    const D3D11_BOX box{static_cast<UINT>(part.left), static_cast<UINT>(part.top), 0, static_cast<UINT>(part.right), static_cast<UINT>(part.bottom), 1};
    g.ctx->UpdateSubresource(g.layer.Get(), 0, &box, bgra + static_cast<size_t>(part.top) * w + part.left, static_cast<UINT>(w * 4), 0);
}

void Presenter::set_owners(const uint8_t* owner, int w, const uint32_t* scenery) {
    if (!m_gpu || w > kTexW || !wants_owners()) return;
    auto& g = *m_gpu;
    if (!g.sharpen) {
        ComPtr<ID3DBlob> code[2];
        const D3D_SHADER_MACRO on[] = {{"LAYERS", "1"}, {}};
        if (FAILED(D3DCompile(kShader, sizeof(kShader) - 1, "mod", on, nullptr, "PSLayers", "ps_4_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code[0], nullptr)) ||
            FAILED(D3DCompile(kShader, sizeof(kShader) - 1, "mod", on, nullptr, "PSSharpen", "ps_4_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code[1], nullptr)) ||
            FAILED(g.device->CreatePixelShader(code[0]->GetBufferPointer(), code[0]->GetBufferSize(), nullptr, &g.layersPs)) ||
            FAILED(g.device->CreatePixelShader(code[1]->GetBufferPointer(), code[1]->GetBufferSize(), nullptr, &g.sharpen))) return;
    }
    if (!g.sceneryView) {
        const CD3D11_TEXTURE2D_DESC who(DXGI_FORMAT_R8_UINT, kTexW, kTexH, 1, 1), what(DXGI_FORMAT_B8G8R8A8_UNORM, kTexW, kTexH, 1, 1);
        if (FAILED(g.device->CreateTexture2D(&who, nullptr, &g.owner)) || FAILED(g.device->CreateShaderResourceView(g.owner.Get(), nullptr, &g.ownerView)) ||
            FAILED(g.device->CreateTexture2D(&what, nullptr, &g.scenery)) || FAILED(g.device->CreateShaderResourceView(g.scenery.Get(), nullptr, &g.sceneryView))) return;
    }
    const D3D11_BOX box{0, 0, 0, static_cast<UINT>(w), kTexH, 1};
    g.ctx->UpdateSubresource(g.owner.Get(), 0, &box, owner, w, 0);
    if (scenery) g.ctx->UpdateSubresource(g.scenery.Get(), 0, &box, scenery, w * 4, 0);
    m_hasScenery = scenery != nullptr;
    m_ownersW = w;
    m_ownersNew = true;
}

void Presenter::set_menu(const std::vector<uint32_t>* bgra, int x, int y, int w, int h) {
    m_menu = bgra;
    m_menuRect = {x, y, x + w, y + h};
    if (!m_gpu) return;
    auto& g = *m_gpu;
    g.menuView.Reset();
    g.menu.Reset();
    if (!bgra || bgra->empty()) return;
    const CD3D11_TEXTURE2D_DESC td(DXGI_FORMAT_B8G8R8A8_UNORM, static_cast<UINT>(w), static_cast<UINT>(h), 1, 1);
    const D3D11_SUBRESOURCE_DATA data{bgra->data(), static_cast<UINT>(w * 4), 0};
    if (SUCCEEDED(g.device->CreateTexture2D(&td, &data, &g.menu))) g.device->CreateShaderResourceView(g.menu.Get(), nullptr, &g.menuView);
}

void Presenter::draw(bool show) {
    if (!m_gpu || !m_gpu->targetView) return;
    if (m_hdr != (m_cfg.hdr && m_hdrScreen) && may_remake() && !create_target()) return; // until the window does it, the picture goes on as it was
    auto& g = *m_gpu;
    auto* ctx = g.ctx.Get();
    ID3D11RenderTargetView* const whole = m_hdr ? g.ready.target.Get() : g.targetView.Get();
    const Placement p = placement();
    Constants c{};
    c.texSize[0] = kTexW;
    c.texSize[1] = kTexH;
    c.scanlines = m_cfg.scanlines;
    c.mask = m_cfg.mask;
    c.bloom = m_cfg.bloom;
    c.sharpness = m_cfg.sharpness;
    c.curvature = m_cfg.curvature;
    c.brightness = m_cfg.brightness;
    c.crt = static_cast<int>(m_cfg.crt);
    c.nearest = m_cfg.filter != Filter::Sharp;
    // At 1080 lines the dots are 1 point wide on a monitor and 2 on a TV; whole points for each group of three, or bands show up.
    c.pitchX = std::max(2.0f, std::round((m_cfg.crt == Crt::Aperture ? 3 : 6) * p.h / 1080));
    c.pitchY = std::max(2.0f, std::round(2 * p.h / 1080));
    c.light = m_cfg.light;
    c.contrast = m_cfg.contrast;
    c.saturation = m_cfg.saturation;
    c.gamma = m_cfg.gamma;
    c.warmth = m_cfg.warmth;
    const bool neutral = !m_cfg.color || (c.light == 1 && c.contrast == 1 && c.saturation == 1 && c.gamma == 1 && c.warmth == 0);
    const bool graded = !neutral && g.scene.fit(g.device.Get(), m_outW, m_outH);
    ID3D11RenderTargetView* const canvas = graded ? g.scene.target.Get() : whole;

    const float black[4] = {0, 0, 0, 1};
    ctx->OMSetRenderTargets(1, &canvas, nullptr);
    ctx->ClearRenderTargetView(canvas, black);
    ctx->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFF);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    ctx->VSSetShader(g.vs.Get(), nullptr, 0);
    ctx->PSSetConstantBuffers(0, 1, g.constants.GetAddressOf());
    ID3D11SamplerState* samplers[] = {g.linear.Get(), g.point.Get()};
    ctx->PSSetSamplers(0, 2, samplers);
    ctx->PSSetShaderResources(0, 1, g.imageView.GetAddressOf());
    const auto pass = [&](ID3D11PixelShader* ps, float x, float y, float w, float h) {
        const D3D11_VIEWPORT vp{x, y, w, h, 0, 1};
        ctx->RSSetViewports(1, &vp);
        ctx->PSSetShader(ps, nullptr, 0);
        ctx->Draw(3, 0);
    };
    const auto source = [&](float x, float y, float w, float h) {
        c.srcOrigin[0] = x / kTexW;
        c.srcOrigin[1] = y / kTexH;
        c.srcSize[0] = w / kTexW;
        c.srcSize[1] = h / kTexH;
        ctx->UpdateSubresource(g.constants.Get(), 0, nullptr, &c, 0, 0);
    };

    if (m_cfg.blurSides && (p.w < m_outW - 1 || p.h < m_outH - 1)) {
        ctx->GenerateMips(g.imageView.Get());
        const float zoom = std::max(m_outW / p.srcW, m_outH / 480.0f), w = m_outW / zoom, h = m_outH / zoom; // fills the window
        source(p.srcX + (p.srcW - w) / 2, (480 - h) / 2, w, h);
        pass(g.sides.Get(), 0, 0, static_cast<float>(m_outW), static_cast<float>(m_outH));
    }
    const auto letters = [&](float left, float top) {
        ctx->OMSetBlendState(g.alpha.Get(), nullptr, 0xFFFFFFFF);
        if (g.layerView && m_layerOn) {
            source(p.srcX * kTexW / m_frameW, 0, p.srcW * kTexW / m_frameW, 480); // the layer covers the whole frame
            ctx->PSSetShaderResources(0, 1, g.layerView.GetAddressOf());
            pass(g.layerPs.Get(), left, top, p.w, p.h);
        }
        if (g.texts.empty()) return;
        ID3D11ShaderResourceView* const cover = m_hidden ? g.hiddenView.Get() : nullptr;
        ctx->PSSetShaderResources(4, 1, &cover);
        uint32_t ink = 0;                                // none has it: a text is opaque
        c.srcOrigin[0] = left - p.srcX * p.w / p.srcW;
        c.srcOrigin[1] = top;
        c.srcSize[0] = p.srcW / p.w;
        c.srcSize[1] = 480 / p.h;
        for (const hd::Overlay& t : g.texts) {
            if (t.color != ink) {
                ink = t.color;
                for (int i = 0; i < 4; ++i) c.ink[i] = (ink >> (i == 3 ? 24 : 16 - 8 * i) & 255) / 255.0f;
                ctx->UpdateSubresource(g.constants.Get(), 0, nullptr, &c, 0, 0);
            }
            hd::Sprite& s = *t.sprite;
            if (!s.texture || s.device != g.number) {
                const CD3D11_TEXTURE2D_DESC td(DXGI_FORMAT_B8G8R8A8_UNORM, static_cast<UINT>(s.w), static_cast<UINT>(s.h), 1, 1, D3D11_BIND_SHADER_RESOURCE, D3D11_USAGE_IMMUTABLE);
                const D3D11_SUBRESOURCE_DATA data{s.bgra.data(), static_cast<UINT>(s.w * 4), 0};
                ComPtr<ID3D11Texture2D> texture;
                ComPtr<ID3D11ShaderResourceView> view;
                if (FAILED(g.device->CreateTexture2D(&td, &data, &texture)) || FAILED(g.device->CreateShaderResourceView(texture.Get(), nullptr, &view))) continue;
                s.texture = {view.Detach(), [](void* v) { static_cast<ID3D11ShaderResourceView*>(v)->Release(); }};
                s.device = g.number;
            }
            auto* view = static_cast<ID3D11ShaderResourceView*>(s.texture.get());
            ctx->PSSetShaderResources(0, 1, &view);
            pass(g.textPs.Get(), left + t.x, top + t.y, static_cast<float>(s.w), static_cast<float>(s.h));
        }
    };
    ID3D11ShaderResourceView* const none[2] = {};
    const bool tube = m_cfg.crt != Crt::Off && g.words.fit(g.device.Get(), static_cast<int>(p.w), static_cast<int>(p.h));
    if (tube) { // the letters go through the old TV: first alone, then with the picture
        constexpr float clear[4] = {};
        ctx->OMSetRenderTargets(1, g.words.target.GetAddressOf(), nullptr);
        ctx->ClearRenderTargetView(g.words.target.Get(), clear);
        letters(0, 0);
        ctx->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFF);
        ctx->OMSetRenderTargets(1, &canvas, nullptr);
        ctx->PSSetShaderResources(0, 1, g.imageView.GetAddressOf());
        ctx->PSSetShaderResources(1, 1, g.words.view.GetAddressOf());
    }
    if (m_ownersOn && g.ownerView && wants_owners()) {
        c.textures = static_cast<int>(m_cfg.textures) + (m_hasScenery && m_cfg.textures != LayerFilter::Same ? 8 : 0);
        c.window = static_cast<int>(m_cfg.interfaceFilter);
        const bool sharpen = (m_cfg.textures == LayerFilter::Fsr || m_cfg.interfaceFilter == LayerFilter::Fsr) && g.layers.fit(g.device.Get(), m_outW, m_outH);
        c.sharpen = sharpen;
        source(p.srcX, 0, p.srcW, 480);
        ID3D11ShaderResourceView* const who[] = {g.ownerView.Get(), g.sceneryView.Get()};
        ctx->PSSetShaderResources(2, 2, who);
        if (sharpen) {
            constexpr float clear[4] = {};
            ctx->OMSetRenderTargets(1, g.layers.target.GetAddressOf(), nullptr);
            ctx->ClearRenderTargetView(g.layers.target.Get(), clear);
        }
        pass(g.layersPs.Get(), p.x, p.y, p.w, p.h);
        if (sharpen) {
            ctx->OMSetRenderTargets(1, &canvas, nullptr);
            ctx->PSSetShaderResources(0, 1, g.layers.view.GetAddressOf());
            pass(g.sharpen.Get(), p.x, p.y, p.w, p.h);
        }
        ctx->PSSetShaderResources(2, 2, none);
    } else {
        source(p.srcX, 0, p.srcW, 480);
        pass(g.picture.Get(), p.x, p.y, p.w, p.h);
    }
    ctx->PSSetShaderResources(0, 2, none);
    if (!tube) letters(p.x, p.y);
    if (graded) {
        ctx->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFF);
        ctx->PSSetShaderResources(0, 1, none);
        ctx->OMSetRenderTargets(1, &whole, nullptr);
        ctx->ClearRenderTargetView(whole, black);
        ctx->PSSetShaderResources(0, 1, g.scene.view.GetAddressOf());
        if (m_cfg.blurSides) pass(g.color.Get(), 0, 0, static_cast<float>(m_outW), static_cast<float>(m_outH));
        else pass(g.color.Get(), p.x, p.y, p.w, p.h);                        // black sides stay black
        ctx->PSSetShaderResources(0, 1, none);
    }
    ctx->OMSetBlendState(g.alpha.Get(), nullptr, 0xFFFFFFFF);
    if (g.menuView) {
        ctx->PSSetShaderResources(0, 1, g.menuView.GetAddressOf());
        pass(g.menuPs.Get(), static_cast<float>(m_menuRect.left), static_cast<float>(m_menuRect.top),
             static_cast<float>(m_menuRect.right - m_menuRect.left), static_cast<float>(m_menuRect.bottom - m_menuRect.top));
    }
    if (m_hdr) {
        c.ink[0] = m_cfg.hdrWhite / 80;
        source(0, 0, 0, 0);
        ctx->OMSetBlendState(nullptr, nullptr, 0xFFFFFFFF);
        ctx->OMSetRenderTargets(1, g.targetView.GetAddressOf(), nullptr);
        ctx->PSSetShaderResources(0, 1, g.ready.view.GetAddressOf());
        pass(g.light.Get(), 0, 0, static_cast<float>(m_outW), static_cast<float>(m_outH));
        ctx->PSSetShaderResources(0, 1, none);
    }
    if (g.swap && show) g.swap->Present(0, 0); // the game sets the pace; Windows shows whole frames
}

bool Presenter::read(bool light, std::vector<uint8_t>& out) {
    auto& g = *m_gpu;
    const CD3D11_TEXTURE2D_DESC td(light ? DXGI_FORMAT_R16G16B16A16_FLOAT : DXGI_FORMAT_B8G8R8A8_UNORM, static_cast<UINT>(m_outW), static_cast<UINT>(m_outH), 1, 1, 0, D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ);
    ComPtr<ID3D11Texture2D> copy;
    D3D11_MAPPED_SUBRESOURCE map{};
    if (FAILED(g.device->CreateTexture2D(&td, nullptr, &copy))) return false;
    g.ctx->CopyResource(copy.Get(), m_hdr && !light ? g.ready.texture.Get() : g.target.Get());
    if (FAILED(g.ctx->Map(copy.Get(), 0, D3D11_MAP_READ, 0, &map))) return false;
    const size_t row = static_cast<size_t>(m_outW) * (light ? 8 : 4);
    out.resize(row * m_outH);
    for (int y = 0; y < m_outH; ++y) std::memcpy(&out[y * row], static_cast<const uint8_t*>(map.pData) + static_cast<size_t>(y) * map.RowPitch, row);
    g.ctx->Unmap(copy.Get(), 0);
    return true;
}

bool Presenter::capture(std::vector<uint8_t>& bgra, int& w, int& h) {
    if (!m_gpu || !m_gpu->target) return false;
    draw(false); // what was shown is no longer in the buffer
    w = m_outW;
    h = m_outH;
    return m_gpu->target && read(false, bgra);
}

bool Presenter::capture_hdr_for_tests(std::vector<uint8_t>& rgba) {
    draw(false);
    return m_hdr && read(true, rgba);
}

std::function<bool(std::vector<uint8_t>&)> Presenter::copy(std::recursive_mutex& drawing) {
    ComPtr<ID3D11Texture2D> texture;
    const int w = m_outW, h = m_outH;
    if (m_gpu && m_gpu->target) {
        draw(false);
        const CD3D11_TEXTURE2D_DESC td(DXGI_FORMAT_B8G8R8A8_UNORM, static_cast<UINT>(w), static_cast<UINT>(h), 1, 1, 0, D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ);
        if (SUCCEEDED(m_gpu->device->CreateTexture2D(&td, nullptr, &texture))) m_gpu->ctx->CopyResource(texture.Get(), m_hdr ? m_gpu->ready.texture.Get() : m_gpu->target.Get()), m_gpu->ctx->Flush();
    }
    return [&drawing, texture, w, h, ctx = m_gpu ? m_gpu->ctx : nullptr](std::vector<uint8_t>& bgra) { // it goes on even if the device is replaced
        if (!texture) return false;
        D3D11_MAPPED_SUBRESOURCE map{};
        for (HRESULT r = DXGI_ERROR_WAS_STILL_DRAWING; r == DXGI_ERROR_WAS_STILL_DRAWING;) {
            Sleep(4);
            const std::lock_guard lock(drawing);
            if (r = ctx->Map(texture.Get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &map); FAILED(r) && r != DXGI_ERROR_WAS_STILL_DRAWING) return false;
        }
        const size_t row = static_cast<size_t>(w) * 4;
        bgra.resize(row * h);
        for (int y = 0; y < h; ++y) std::memcpy(&bgra[y * row], static_cast<const uint8_t*>(map.pData) + static_cast<size_t>(y) * map.RowPitch, row);
        const std::lock_guard lock(drawing);
        ctx->Unmap(texture.Get(), 0);
        return true;
    };
}

} // namespace mod
