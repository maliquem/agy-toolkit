// Um jogo de mentira do ano 2000, para provar a base e os programas sem tocar em jogo de ninguém: DirectDraw exclusivo, 640x480 de 16 bits, 25 turnos por
// segundo, laço que gasta um núcleo inteiro, texto por GDI e save na própria pasta. Setas andam, Enter fala, S salva, Esc sai.
#include <ddraw.h>
#include <windows.h>
#include <mmsystem.h>

#include <cstdint>
#include <cstdio>

static IDirectDrawSurface *g_front, *g_back;
static bool g_quit, g_talk;
static int g_x = 320, g_y = 240, g_camera, g_turn;

static LRESULT CALLBACK proc(HWND w, UINT m, WPARAM wp, LPARAM lp) {
    if (m == WM_DESTROY) { g_quit = true; PostQuitMessage(0); return 0; }
    if (m == WM_KEYDOWN && wp == VK_ESCAPE) DestroyWindow(w);
    if (m == WM_KEYDOWN && wp == VK_RETURN) g_talk = !g_talk;
    if (m == WM_KEYDOWN && wp == 'S') if (FILE* f = std::fopen("SAVE.DAT", "wb")) { const int s[3] = {0x31564153, g_x, g_y}; std::fwrite(s, sizeof(s), 1, f); std::fclose(f); }
    return DefWindowProcA(w, m, wp, lp);
}

static void turn() {
    const auto down = [](int k) { return GetAsyncKeyState(k) < 0; };
    if (down(VK_LEFT)) g_x -= 4, g_camera -= 4;
    if (down(VK_RIGHT)) g_x += 4, g_camera += 4;
    if (down(VK_UP)) g_y -= 4;
    if (down(VK_DOWN)) g_y += 4;
    ++g_turn;
}

static void draw() {
    DDSURFACEDESC d{};
    d.dwSize = sizeof(d);
    if (FAILED(g_back->Lock(nullptr, &d, DDLOCK_WAIT, nullptr))) return;
    for (int y = 0; y < 480; ++y) {
        auto* row = reinterpret_cast<uint16_t*>(static_cast<uint8_t*>(d.lpSurface) + y * d.lPitch);
        for (int x = 0; x < 640; ++x) {
            const int u = x + g_camera;
            row[x] = static_cast<uint16_t>((u >> 5 ^ y >> 5) & 1 ? 0x2C45 : 0x3506);                    // chão em xadrez
            if (x >= 304 && x < 336 && y >= g_y - 24 && y < g_y + 24) row[x] = y < g_y - 8 ? 0xFE73 : 0xC986; // o boneco
        }
    }
    g_back->Unlock(nullptr);
    HDC dc;
    if (FAILED(g_back->GetDC(&dc))) return;
    char line[64];
    std::snprintf(line, sizeof(line), "Turno %d  Lugar %d,%d", g_turn, g_x, g_y);
    SetBkMode(dc, TRANSPARENT);
    SetTextColor(dc, RGB(255, 255, 255));
    TextOutA(dc, 8, 8, line, lstrlenA(line));
    if (g_talk) {
        const RECT box{40, 360, 600, 460};
        FillRect(dc, &box, static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
        TextOutA(dc, 56, 376, "Bem-vinda a ilha de teste.", 26);
    }
    g_back->ReleaseDC(dc);
}

int WINAPI WinMain(HINSTANCE inst, HINSTANCE, LPSTR, int) {
    WNDCLASSA c{};
    c.lpfnWndProc = proc;
    c.hInstance = inst;
    c.lpszClassName = "IlhaDeTeste";
    RegisterClassA(&c);
    const HWND w = CreateWindowExA(WS_EX_TOPMOST, "IlhaDeTeste", "Ilha de Teste", WS_POPUP, 0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN), nullptr, nullptr, inst, nullptr);
    ShowWindow(w, SW_SHOW);
    IDirectDraw* dd = nullptr;
    if (FAILED(DirectDrawCreate(nullptr, &dd, nullptr)) || FAILED(dd->SetCooperativeLevel(w, DDSCL_EXCLUSIVE | DDSCL_FULLSCREEN)) || FAILED(dd->SetDisplayMode(640, 480, 16)))
        return MessageBoxA(w, "O modo 640x480 de 16 bits nao abriu.", "Ilha de Teste", MB_OK), 1;
    DDSURFACEDESC d{};
    d.dwSize = sizeof(d);
    d.dwFlags = DDSD_CAPS | DDSD_BACKBUFFERCOUNT;
    d.ddsCaps.dwCaps = DDSCAPS_PRIMARYSURFACE | DDSCAPS_FLIP | DDSCAPS_COMPLEX;
    d.dwBackBufferCount = 1;
    if (FAILED(dd->CreateSurface(&d, &g_front, nullptr))) return 1;
    DDSCAPS back{DDSCAPS_BACKBUFFER};
    if (FAILED(g_front->GetAttachedSurface(&back, &g_back))) return 1;
    DWORD last = timeGetTime();
    while (!g_quit) {
        MSG m;
        while (PeekMessageA(&m, nullptr, 0, 0, PM_REMOVE)) DispatchMessageA(&m);
        if (timeGetTime() - last < 40) continue;                                                       // gasta um núcleo, como os antigos
        last += 40;
        turn();
        draw();
        g_front->Flip(nullptr, DDFLIP_WAIT);
    }
    return 0;
}
