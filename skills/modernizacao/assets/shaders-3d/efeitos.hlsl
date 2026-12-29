// Oclusão (AO), luz indireta, brilho difuso, nitidez e máscara do HDR para jogo 3D em Direct3D 9 (ps_3_0). Guia: references/3d.md
// Os alvos cobrem só a área 3D e o resultado entra por mistura (cena * (luz indireta + AO)), sem copiar o quadro. Rodar depois da cena 3D e antes da interface.
// Precisa da profundidade como textura (INTZ, ou RESZ para copiar a que o jogo já tem). A nitidez segue a ideia do AMD FidelityFX CAS (MIT).
sampler2D s0 : register(s0); sampler2D s1 : register(s1); sampler2D s2 : register(s2); sampler2D s3 : register(s3); sampler2D s4 : register(s4);
float4 P : register(c0);   // P33, P43, tan x, tan y da projeção
float4 A : register(c1);   // 1/larg, 1/alt, larg, alt do alvo reduzido
float4 Q : register(c2);   // parâmetros do passo
float4 R : register(c3);   // área 3D dentro do quadro: x, y, larg, alt em 0..1
float4 F : register(c4);   // 1/larg, 1/alt, larg, alt do quadro
static const float3 LU = float3(.299, .587, .114);
void vs_quad(float4 p : POSITION, float2 t : TEXCOORD0, out float4 o : POSITION, out float2 u : TEXCOORD0) { o = p; u = t; }
float linear_z(float d) { return d >= .99995 ? -1 : P.y / (d - P.x); }
float z_de(float2 u) { return tex2Dlod(s0, float4(u, 0, 0)).r; }
float3 vista(float2 u, float z) { return float3((u.x * 2 - 1) * P.z * z, (1 - u.y * 2) * P.w * z, z); }
float ruido(float2 p) { p = floor(p); p -= 1024 * floor(p / 1024); return frac(52.9829189 * frac(p.x * .06711056 + p.y * .00583715)); }
float3 normal_de(float2 u, float z, float3 p, float2 t) {
    float e = z_de(u - float2(t.x, 0)), d = z_de(u + float2(t.x, 0)), c = z_de(u - float2(0, t.y)), b = z_de(u + float2(0, t.y));
    e = e < 0 ? z : e; d = d < 0 ? z : d; c = c < 0 ? z : c; b = b < 0 ? z : b;
    float3 x = abs(z - e) < abs(d - z) ? p - vista(u - float2(t.x, 0), e) : vista(u + float2(t.x, 0), d) - p;
    float3 y = abs(z - c) < abs(b - z) ? p - vista(u - float2(0, t.y), c) : vista(u + float2(0, t.y), b) - p;
    float3 n = cross(x, y); float l = dot(n, n); if (l < 1e-12) return float3(0, 0, -1);
    n *= rsqrt(l); return dot(n, p) > 0 ? -n : n;
}
float4 ps_z(float2 u : TEXCOORD0) : COLOR0 {
    float2 px = floor((R.xy + (floor(u * A.zw) + .5) * A.xy * R.zw) * F.zw - .25) + .5;  // centro exato de um pixel; o -.25 foge da divisa entre dois, onde o arredondamento alternava
    return float4(linear_z(tex2Dlod(s0, float4(px * F.xy, 0, 0)).r), 0, 0, 1);
}
// Q: raio no mundo, força, viés, distância em que some
float4 ps_ao(float2 u : TEXCOORD0) : COLOR0 {
    float z = z_de(u); if (z < 0) return float4(1, .5, .5, 0);
    float3 p = vista(u, z), n = normal_de(u, z, p, A.xy); float some = 1 - smoothstep(Q.w * .6, Q.w, z);
    float ru = clamp(Q.x / (2 * P.z * z), A.x * 3, .09), rm = ru * 2 * P.z * z; float2 r2 = float2(ru, ru * A.z * A.y);
    float giro = ruido(u * A.zw) * 3.14159265, oc = 0, so = 0;
    [unroll] for (int i = 0; i < 8; i++) {
        float t = (i + .5) / 8, r = lerp(.18, 1, pow(t, .72)), pe = lerp(1.3, .85, r), a = i * (3.14159265 / 8) + giro; float2 o = float2(cos(a), sin(a)) * r * r2, ua = saturate(u + o), ub = saturate(u - o);
        float za = z_de(ua), zb = z_de(ub); float3 da = vista(ua, max(za, .01)) - p, db = vista(ub, max(zb, .01)) - p; float la = length(da), lb = length(db);
        float qa = saturate(1 - la / (rm * 1.75)), qb = saturate(1 - lb / (rm * 1.75)); qa *= qa * (za >= 0); qb *= qb * (zb >= 0);
        float ha = dot(n, da) / (la + .04 * rm), hb = dot(n, db) / (lb + .04 * rm);
        float dois = smoothstep(.02, .14, qa) * smoothstep(.02, .14, qb);  // pares opostos se anulam em superfície plana inclinada
        oc += lerp((max(ha - Q.z, 0) * qa + max(hb - Q.z, 0) * qb) * .6, max((ha + hb) * .5 - Q.z, 0) * 1.85 * max(qa, qb), dois) * pe; so += pe;
    }
    float ao = pow(saturate(1 - oc / so * Q.y), 1.45); return float4(lerp(1, ao, some), n * .5 + .5);
}
// Q: direção do passo
float4 ps_ao_borra(float2 u : TEXCOORD0) : COLOR0 {
    float4 c = tex2D(s1, u); float z = z_de(u); if (z < 0) return float4(1, c.gba);
    float3 n = c.gba * 2 - 1; float so = c.r * .227, pe = .227, tol = 1 / max(.02 * z, z * .045); static const float g[4] = {.1946, .1216, .0541, .0162};
    [unroll] for (int k = 1; k <= 4; k++) [unroll] for (int l = -1; l <= 1; l += 2) {
        float2 v = saturate(u + Q.xy * k * l); float4 a = tex2Dlod(s1, float4(v, 0, 0)); float y = z_de(v), d = (y - z) * tol, w = g[k - 1] * (y >= 0) * exp(-d * d * 2.8) * pow(saturate(dot(n, a.gba * 2 - 1)), 6);
        so += a.r * w; pe += w;
    }
    return float4(so / pe, c.gba);
}
// cena reduzida, com menos peso para pontos muito claros (eles piscariam). Q.xy = passo da origem; R = recorte
float4 ps_reduz(float2 u : TEXCOORD0) : COLOR0 {
    u = R.xy + u * R.zw; float3 s = 0; float w = 0;
    [unroll] for (int i = 0; i < 4; i++) { float3 c = tex2D(s0, u + Q.xy * float2(i % 2 ? 1 : -1, i / 2 ? 1 : -1)).rgb; float k = 1 / (1 + dot(c, LU)); s += c * k; w += k; }
    return float4(s / w, 1);
}
// Q: raio no mundo, ganho, distância em que some
float4 ps_gi(float2 u : TEXCOORD0) : COLOR0 {
    float z = z_de(u); if (z < 0) return float4(0, 0, 0, 1);
    float3 p = vista(u, z), n = normal_de(u, z, p, F.xy), s = 0; float some = 1 - smoothstep(Q.z * .6, Q.z, z);
    float ru = clamp(Q.x / (2 * P.z * z), A.x * 4, .22), rm = ru * 2 * P.z * z; float2 r2 = float2(ru, ru * A.z * A.y); float giro = ruido(u * A.zw) * 6.2831853;
    [unroll] for (int i = 0; i < 12; i++) {
        float r = pow((i + .5) / 12, .78), a = i * 2.39996323 + giro; float2 v = saturate(u + float2(cos(a), sin(a)) * r * r2); float y = z_de(v); float3 d = vista(v, max(y, .01)) - p; float l = length(d), q = l / rm;
        float3 c = i < 4 ? tex2Dlod(s1, float4(v, 0, 0)).rgb : tex2Dlod(s2, float4(v, 0, 0)).rgb;
        s += c * smoothstep(.06, .5, dot(c, LU)) * saturate(dot(n, d / max(l, 1e-4)) + .1) * saturate(1 - q * .85) / (.24 + q * q * 2.1) * (y >= 0 && q > .025);
    }
    return float4(saturate(s * Q.y / 12 * some), 1);
}
float4 ps_gi_borra(float2 u : TEXCOORD0) : COLOR0 {
    float3 c = tex2D(s1, u).rgb; float z = z_de(u); if (z < 0) return float4(0, 0, 0, 1);
    float a = z_de(saturate(u + Q.xy)), b = z_de(saturate(u - Q.xy)); a = a >= 0 ? a - z : 0; b = b >= 0 ? z - b : 0; float inc = abs(a) < abs(b) ? a : b;
    float3 s = c * .227; float pe = .227, tol = 1 / (z * .075); static const float g[4] = {.1946, .1216, .0541, .0162};
    [unroll] for (int k = 1; k <= 4; k++) [unroll] for (int l = -1; l <= 1; l += 2) { float2 v = saturate(u + Q.xy * k * l); float y = z_de(v), d = (y - z - inc * k * l) * tol, w = g[k - 1] * (y >= 0) * exp(-d * d * 2.2); s += tex2Dlod(s1, float4(v, 0, 0)).rgb * w; pe += w; }
    return float4(s / pe, 1);
}
// s0 z reduzido, s1 AO, s2 luz indireta, s3 profundidade do quadro, s4 cena bem reduzida. Q: AO ligado, luz ligada, força da luz
// saída misturada como cena * (rgb + alfa); as amostras do outro lado de uma borda não entram (sem halo)
float4 ps_junta(float2 u : TEXCOORD0) : COLOR0 {
    float z = linear_z(tex2Dlod(s3, float4(R.xy + u * R.zw, 0, 0)).r); if (z < 0) return float4(0, 0, 0, 1);
    float2 g = u * A.zw - .5, b = floor(g), f = g - b; float ao = 0, so = 0; float3 gi = 0;
    [unroll] for (int i = 0; i < 4; i++) {
        float2 o = float2(i % 2, i / 2), v = (b + o + .5) * A.xy, h = lerp(1 - f, f, o); float y = z_de(v), d = abs(y - z) / (z * .02), w = (h.x * h.y + .001) / (1 + d * d * d * d) * (y >= 0) + 1e-6;
        ao += tex2Dlod(s1, float4(v, 0, 0)).r * w; gi += tex2Dlod(s2, float4(v, 0, 0)).rgb * w; so += w;
    }
    ao = Q.x > .5 ? ao / so : 1; float lu = dot(tex2Dlod(s4, float4(u, 0, 0)).rgb, LU); ao = lerp(ao, 1, saturate(lu * .8));
    gi = Q.y > .5 ? gi / so * Q.z * (1 - saturate(lu * .78)) / (lu + .25) : 0;
    return float4(saturate(gi), ao);
}
float4 ps_mostra(float2 u : TEXCOORD0) : COLOR0 { return tex2D(s0, u) * Q.x + Q.y; }
// brilho difuso: Q.x limiar, Q.y joelho; depois desce e sobe
float4 ps_claro(float2 u : TEXCOORD0) : COLOR0 { float3 c = tex2D(s0, u).rgb; c *= c; float b = dot(c, LU) * .55 + max(c.r, max(c.g, c.b)) * .45, k = clamp(b - Q.x + Q.y, 0, 2 * Q.y); return float4(c * saturate(max(k * k / (4 * Q.y + 1e-4), b - Q.x) / max(b, 1e-4) * 1.65), 1); }
float4 ps_desce(float2 u : TEXCOORD0) : COLOR0 { float2 h = Q.xy; return float4((tex2D(s0, u).rgb * 4 + tex2D(s0, u - h).rgb + tex2D(s0, u + h).rgb + tex2D(s0, u + float2(h.x, -h.y)).rgb + tex2D(s0, u + float2(-h.x, h.y)).rgb) / 8, 1); }
float4 ps_sobe(float2 u : TEXCOORD0) : COLOR0 {
    float2 h = Q.xy; return float4((tex2D(s0, u + float2(-h.x * 2, 0)).rgb + tex2D(s0, u + float2(h.x * 2, 0)).rgb + tex2D(s0, u + float2(0, h.y * 2)).rgb + tex2D(s0, u - float2(0, h.y * 2)).rgb
        + 2 * (tex2D(s0, u + h).rgb + tex2D(s0, u - h).rgb + tex2D(s0, u + float2(h.x, -h.y)).rgb + tex2D(s0, u + float2(-h.x, h.y)).rgb)) / 12, 1);
}
float4 ps_brilho(float2 u : TEXCOORD0) : COLOR0 { return float4(sqrt(saturate(tex2D(s0, u).rgb * Q.x)), 1); }
// nitidez adaptada ao contraste (CAS); limitada aos vizinhos
float4 ps_nitidez(float2 u : TEXCOORD0) : COLOR0 {
    float2 t = F.xy; float3 c = tex2D(s0, u).rgb, n = tex2D(s0, u - float2(0, t.y)).rgb, s = tex2D(s0, u + float2(0, t.y)).rgb, o = tex2D(s0, u - float2(t.x, 0)).rgb, l = tex2D(s0, u + float2(t.x, 0)).rgb;
    float3 a = min(c, min(min(n, s), min(o, l))), b = max(c, max(max(n, s), max(o, l))), w = sqrt(saturate(min(a, 1 - b) / max(b, 1e-4))) * (-1 / lerp(8, 5, Q.x));
    return float4(clamp((c + (n + s + o + l) * w) / (1 + 4 * w), a * .96, min(1, b * 1.04)), 1);
}
// máscara do HDR: 1 onde o quadro final (s0) ainda é a cena 3D (s1), sem interface por cima. Meia resolução: olha o próprio 2x2 e um ponto em volta, para a borda da moldura não brilhar. Q.xy = meio pixel da tela
float4 ps_mascara(float2 u : TEXCOORD0) : COLOR0 { float m = 1; [unroll] for (int i = 0; i < 36; i++) { float2 v = u + Q.xy * float2(i % 6 * 2 - 3, i / 6 * 2 - 3); float3 d = abs(tex2Dlod(s0, float4(v, 0, 0)).rgb - tex2Dlod(s1, float4(v, 0, 0)).rgb); m = min(m, max(d.r, max(d.g, d.b)) < .006); } return m; }
