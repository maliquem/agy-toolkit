// D3D11 (vs4/ps4) da saída HDR. t0 = imagem pronta (sRGB), t1 = máscara da cena. k: papel e pico, em unidades de 80 nits
Texture2D t0 : register(t0); Texture2D t1 : register(t1); SamplerState am : register(s0); cbuffer C : register(b0) { float4 k; };
void vs4_hdr(uint i : SV_VertexID, out float4 p : SV_Position, out float2 u : TEXCOORD0) { u = float2((i << 1) & 2, i & 2); p = float4(u * float2(2, -2) + float2(-1, 1), 0, 1); }
float4 ps4_hdr(float4 p : SV_Position, float2 u : TEXCOORD0) : SV_Target {
    float3 c = t0.Load(int3(p.xy, 0)).rgb, l = c <= .04045 ? c / 12.92 : pow((c + .055) / 1.055, 2.4); float m = t1.Sample(am, u).r, a = max(c.r, max(c.g, c.b)), s = smoothstep(.62, 1, a);
    return float4(l * lerp(k.x, max(k.x, k.y), s * s * m), 1);  // só o claro da cena passa do branco de papel
}
