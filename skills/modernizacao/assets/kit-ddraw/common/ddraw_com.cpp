#include "ddraw_com.h"

#include "runtime_util.h"

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstring>
#include <memory>
#include <mutex>
#include <vector>

namespace mod {
namespace {

// Explicit COM IIDs (avoids linking legacy dxguid.lib).
constexpr GUID kIID_IUnknown =
    {0x00000000u, 0x0000u, 0x0000u, {0xC0u, 0x00u, 0x00u, 0x00u, 0x00u, 0x00u, 0x00u, 0x46u}};
constexpr GUID kIID_IDirectDraw =
    {0x6C14DB80u, 0xA733u, 0x11CEu, {0xA5u, 0x21u, 0x00u, 0x20u, 0xAFu, 0x0Bu, 0xE5u, 0x60u}};
constexpr GUID kIID_IDirectDraw2 =
    {0xB3A6F3E0u, 0x2B43u, 0x11CFu, {0xA2u, 0xDEu, 0x00u, 0xAAu, 0x00u, 0xB9u, 0x33u, 0x56u}};
constexpr GUID kIID_IDirectDrawSurface =
    {0x6C14DB81u, 0xA733u, 0x11CEu, {0xA5u, 0x21u, 0x00u, 0x20u, 0xAFu, 0x0Bu, 0xE5u, 0x60u}};
constexpr GUID kIID_IDirectDrawSurface2 =
    {0x57805885u, 0x6EECu, 0x11CFu, {0x94u, 0x41u, 0xA8u, 0x23u, 0x03u, 0xC1u, 0x0Eu, 0x27u}};
constexpr GUID kIID_IDirectDrawSurface3 =
    {0xDA044E00u, 0x69B2u, 0x11D0u, {0xA1u, 0xD5u, 0x00u, 0xAAu, 0x00u, 0xB8u, 0xDFu, 0xBBu}};
constexpr GUID kIID_IDirectDrawClipper =
    {0x6C14DB85u, 0xA733u, 0x11CEu, {0xA5u, 0x21u, 0x00u, 0x20u, 0xAFu, 0x0Bu, 0xE5u, 0x60u}};
constexpr GUID kIID_IDirectDrawPalette =
    {0x6C14DB84u, 0xA733u, 0x11CEu, {0xA5u, 0x21u, 0x00u, 0x20u, 0xAFu, 0x0Bu, 0xE5u, 0x60u}};
// Private internal IID for recovering SurfaceState* safely across the versions of IDirectDrawSurface.
constexpr GUID kIID_SurfaceInternal =
    {0x48534A32u, 0x4C53u, 0x5552u, {0x46u, 0x49u, 0x4Eu, 0x54u, 0x00u, 0x01u, 0x20u, 0x01u}};

bool guid_eq(REFIID a, const GUID& b) {
    return std::memcmp(&a, &b, sizeof(GUID)) == 0;
}

struct DeviceState {
    DirectDrawCallbacks callbacks;
    std::mutex mutex;
    int displayWidth = 640;
    int displayHeight = 480;
    int displayBpp = 16;
    PALETTEENTRY colors[256]{};   // of the primary surface, 8 bits per point

    void fill_pixel_format(DDPIXELFORMAT& pf) const {
        fill_ddpixelformat(pf);
        if (displayBpp != 8) return;
        pf.dwFlags = DDPF_RGB | DDPF_PALETTEINDEXED8;
        pf.dwRGBBitCount = 8;
        pf.dwRBitMask = pf.dwGBitMask = pf.dwBBitMask = 0;
    }

    void present(const uint8_t* pixels, int pitchBytes, int width, int height) {
        if (!pixels || width <= 0 || height <= 0 || !callbacks.onPresentFrame) return;
        std::lock_guard<std::mutex> lk(mutex);
        frame.resize(static_cast<size_t>(width) * height);
        uint32_t* const look = g_frameColors;
        for (int i = 0; i < 256; ++i) look[i] = 0xFF000000u | colors[i].peRed << 16 | colors[i].peGreen << 8 | colors[i].peBlue;
        for (int y = 0; y < height; ++y) {
            const uint8_t* in = pixels + static_cast<size_t>(y) * pitchBytes;
            uint32_t* out = frame.data() + static_cast<size_t>(y) * width;
            if (displayBpp == 8) {
                for (int x = 0; x < width; ++x) out[x] = look[in[x]];
                continue;
            }
            for (int x = 0; x < width; ++x) out[x] = frame_color(reinterpret_cast<const uint16_t*>(in)[x]);
        }
        g_framePoints = {pixels, pitchBytes, width, height};
        callbacks.onPresentFrame(frame.data(), width, height);
    }

private:
    std::vector<uint32_t> frame;
};

// The pixels of a surface are a GDI bitmap: the DC of GetDC draws straight on them, without copies.
struct Dib {
    HDC dc = nullptr;
    HBITMAP bmp = nullptr;
    HGDIOBJ oldBmp = nullptr;
    uint8_t* bits = nullptr;
    size_t bytes = 0;

    Dib(int width, int height, int pitch, int bpp) : bytes(static_cast<size_t>(pitch) * height) {
        struct {
            BITMAPINFOHEADER hdr;
            DWORD masks[256];       // or the colors
        } bmi{};
        bmi.hdr = {sizeof(BITMAPINFOHEADER), width, -height, 1, static_cast<WORD>(bpp), static_cast<DWORD>(bpp == 8 ? BI_RGB : BI_BITFIELDS), 0, 0, 0, 0, 0};
        DDPIXELFORMAT pf{};
        fill_ddpixelformat(pf);
        if (bpp != 8) {
            bmi.masks[0] = pf.dwRBitMask;
            bmi.masks[1] = pf.dwGBitMask;
            bmi.masks[2] = pf.dwBBitMask;
        }
        dc = CreateCompatibleDC(nullptr);
        void* p = nullptr;
        bmp = CreateDIBSection(dc, reinterpret_cast<const BITMAPINFO*>(&bmi), DIB_RGB_COLORS, &p, nullptr, 0);
        bits = static_cast<uint8_t*>(p);
        if (bmp) oldBmp = SelectObject(dc, bmp);
    }
    ~Dib() {
        if (bmp) {
            SelectObject(dc, oldBmp);
            DeleteObject(bmp);
        }
        if (dc) DeleteDC(dc);
    }
    Dib(const Dib&) = delete;
    Dib& operator=(const Dib&) = delete;
    uint8_t* data() const { return bits; }
};

struct SurfaceState {
    std::shared_ptr<DeviceState> device;
    std::mutex mutex;
    int width = 640;
    int height = 480;
    int point = 2;                // bytes
    int pitch = 1280;
    DWORD caps = 0;
    DWORD backBufferCount = 0;
    bool isPrimary = false;
    bool hasSrcColorKey = false;
    DDCOLORKEY srcColorKey{};
    bool hasDstColorKey = false;
    DDCOLORKEY dstColorKey{};
    std::unique_ptr<Dib> dib;
    std::shared_ptr<SurfaceState> backBuffer;
    IDirectDrawClipper* clipper = nullptr;
    IDirectDrawPalette* palette = nullptr;

    SurfaceState(std::shared_ptr<DeviceState> dev, int w, int h, DWORD capsFlags)
        : device(std::move(dev)), width(std::max(1, w)), height(std::max(1, h)), caps(capsFlags) {
        point = device->displayBpp == 8 ? 1 : 2;
        pitch = ((width * point + 3) & ~3);
        isPrimary = (capsFlags & DDSCAPS_PRIMARYSURFACE) != 0;
        dib = std::make_unique<Dib>(width, height, pitch, point * 8);
    }

    ~SurfaceState() {
        if (clipper) {
            clipper->Release();
            clipper = nullptr;
        }
        if (palette) {
            palette->Release();
            palette = nullptr;
        }
    }

    void fill_desc1(DDSURFACEDESC& ddsd, bool includeSurfacePtr) const {
        std::memset(&ddsd, 0, sizeof(DDSURFACEDESC));
        ddsd.dwSize = sizeof(DDSURFACEDESC);
        ddsd.dwFlags = DDSD_CAPS | DDSD_HEIGHT | DDSD_WIDTH | DDSD_PITCH | DDSD_PIXELFORMAT;
        if (backBufferCount > 0) ddsd.dwFlags |= DDSD_BACKBUFFERCOUNT;
        if (includeSurfacePtr) ddsd.dwFlags |= DDSD_LPSURFACE;
        ddsd.dwWidth = static_cast<DWORD>(width);
        ddsd.dwHeight = static_cast<DWORD>(height);
        ddsd.lPitch = pitch;
        ddsd.dwBackBufferCount = backBufferCount;
        ddsd.lpSurface = includeSurfacePtr ? dib->data() : nullptr;
        device->fill_pixel_format(ddsd.ddpfPixelFormat);
        ddsd.ddsCaps.dwCaps = caps;
    }

    void notify_if_primary_locked() {
        if (isPrimary && device) {
            device->present(dib->data(), pitch, width, height);
        }
    }

    HRESULT do_blt(
        LPRECT lpDestRect,
        SurfaceState* src,
        LPRECT lpSrcRect,
        DWORD dwFlags,
        LPDDBLTFX lpDDBltFx,
        bool allowPrimaryWindowRectNormalize = true) {
        RECT origDst{0, 0, full_blt_width(width), height};
        if (lpDestRect) {
            origDst = *lpDestRect;
            // In windowed mode a game may pass a full-size screen-space window rect to Primary->Blt;
            // normalize ONLY when the rect covers the full surface (never partial/clipped sprite blits).
            if (allowPrimaryWindowRectNormalize && isPrimary &&
                (origDst.right - origDst.left) >= width &&
                (origDst.bottom - origDst.top) >= height &&
                (origDst.left != 0 || origDst.top != 0 || origDst.right != width || origDst.bottom != height)) {
                origDst = RECT{0, 0, width, height};
            }
        }
        const LONG origDstW = origDst.right - origDst.left;
        const LONG origDstH = origDst.bottom - origDst.top;
        if (origDstW <= 0 || origDstH <= 0) {
            return DD_OK;
        }

        RECT clipDst{
            std::max<LONG>(origDst.left, 0),
            std::max<LONG>(origDst.top, 0),
            std::min<LONG>(origDst.right, width),
            std::min<LONG>(origDst.bottom, height),
        };
        if (clipDst.left >= clipDst.right || clipDst.top >= clipDst.bottom) {
            return DD_OK;
        }

        if ((dwFlags & DDBLT_COLORFILL) != 0 && lpDDBltFx) {
            std::lock_guard<std::mutex> lk(mutex);
            const auto fill = [&]<typename Point>(Point color) {
                for (LONG y = clipDst.top; y < clipDst.bottom; ++y) {
                    auto* row = reinterpret_cast<Point*>(dib->data() + static_cast<size_t>(y) * pitch);
                    std::fill(row + clipDst.left, row + clipDst.right, color);
                }
            };
            if (point == 1) fill(static_cast<uint8_t>(lpDDBltFx->dwFillColor));
            else fill(static_cast<uint16_t>(lpDDBltFx->dwFillColor));
            notify_if_primary_locked();
            return DD_OK;
        }

        if (!src) {
            return DD_OK;
        }

        RECT origSrc{0, 0, full_blt_width(src->width), src->height};
        if (lpSrcRect) {
            origSrc = *lpSrcRect;
        }
        const LONG origSrcW = origSrc.right - origSrc.left;
        const LONG origSrcH = origSrc.bottom - origSrc.top;
        if (origSrcW <= 0 || origSrcH <= 0) {
            return DD_OK;
        }

        // Avoid self-deadlock if src == this; read src color-key state under lock.
        std::unique_lock<std::mutex> lkDst(mutex, std::defer_lock);
        std::unique_lock<std::mutex> lkSrc(src->mutex, std::defer_lock);
        if (src == this) {
            lkDst.lock();
        } else {
            std::lock(lkDst, lkSrc);
        }

        const bool useKeySrc = (dwFlags & DDBLT_KEYSRC) != 0 && src->hasSrcColorKey;
        const bool useKeyOverride = (dwFlags & DDBLT_KEYSRCOVERRIDE) != 0 && lpDDBltFx != nullptr;
        const uint16_t keyLo = useKeyOverride
                                   ? static_cast<uint16_t>(lpDDBltFx->ddckSrcColorkey.dwColorSpaceLowValue & 0xFFFFu)
                                   : static_cast<uint16_t>(src->srcColorKey.dwColorSpaceLowValue & 0xFFFFu);
        const uint16_t keyHi = useKeyOverride
                                   ? static_cast<uint16_t>(lpDDBltFx->ddckSrcColorkey.dwColorSpaceHighValue & 0xFFFFu)
                                   : static_cast<uint16_t>(src->srcColorKey.dwColorSpaceHighValue & 0xFFFFu);
        const bool checkKey = useKeySrc || useKeyOverride;

        const auto copy = [&]<typename Point>(Point) {
            if (origSrcW == origDstW && origSrcH == origDstH) {
                // Exact 1:1 blit: adjust src rect by the same edges clipped off dst, then clip src symmetrically.
                RECT srcRc = origSrc;
                srcRc.left += (clipDst.left - origDst.left);
                srcRc.top += (clipDst.top - origDst.top);
                srcRc.right -= (origDst.right - clipDst.right);
                srcRc.bottom -= (origDst.bottom - clipDst.bottom);

                if (srcRc.left < 0) {
                    clipDst.left -= srcRc.left;
                    srcRc.left = 0;
                }
                if (srcRc.top < 0) {
                    clipDst.top -= srcRc.top;
                    srcRc.top = 0;
                }
                if (srcRc.right > src->width) {
                    clipDst.right -= (srcRc.right - src->width);
                    srcRc.right = src->width;
                }
                if (srcRc.bottom > src->height) {
                    clipDst.bottom -= (srcRc.bottom - src->height);
                    srcRc.bottom = src->height;
                }
                const int copyW = static_cast<int>(clipDst.right - clipDst.left);
                const int copyH = static_cast<int>(clipDst.bottom - clipDst.top);
                if (copyW <= 0 || copyH <= 0) {
                    return;
                }

                if (!checkKey && src != this) {
                    const size_t copyBytes = static_cast<size_t>(copyW) * sizeof(Point);
                    for (int y = 0; y < copyH; ++y) {
                        std::memcpy(
                            dib->data() + static_cast<size_t>(clipDst.top + y) * pitch + static_cast<size_t>(clipDst.left) * sizeof(Point),
                            src->dib->data() + static_cast<size_t>(srcRc.top + y) * src->pitch + static_cast<size_t>(srcRc.left) * sizeof(Point),
                            copyBytes);
                    }
                } else {
                    std::vector<uint8_t> selfCopy;
                    const uint8_t* srcBase = src->dib->data();
                    if (src == this) {
                        selfCopy.assign(dib->bits, dib->bits + dib->bytes);
                        srcBase = selfCopy.data();
                    }
                    for (int y = 0; y < copyH; ++y) {
                        const auto* srcRow = reinterpret_cast<const Point*>(srcBase + static_cast<size_t>(srcRc.top + y) * src->pitch);
                        auto* dstRow = reinterpret_cast<Point*>(dib->data() + static_cast<size_t>(clipDst.top + y) * pitch);
                        for (int x = 0; x < copyW; ++x) {
                            const Point px = srcRow[srcRc.left + x];
                            if (checkKey && px >= keyLo && px <= keyHi) continue;
                            dstRow[clipDst.left + x] = px;
                        }
                    }
                }
            } else {
                // Stretched blit: sample each clipped destination pixel against unclipped origDst/origSrc.
                std::vector<uint8_t> selfCopy;
                const uint8_t* srcBase = src->dib->data();
                if (src == this) {
                    selfCopy.assign(dib->bits, dib->bits + dib->bytes);
                    srcBase = selfCopy.data();
                }
                for (LONG dy = clipDst.top; dy < clipDst.bottom; ++dy) {
                    const int sy = static_cast<int>(
                        origSrc.top + (static_cast<int64_t>(dy - origDst.top) * origSrcH) / origDstH);
                    if (sy < 0 || sy >= src->height) continue;
                    const auto* srcRow = reinterpret_cast<const Point*>(srcBase + static_cast<size_t>(sy) * src->pitch);
                    auto* dstRow = reinterpret_cast<Point*>(dib->data() + static_cast<size_t>(dy) * pitch);
                    for (LONG dx = clipDst.left; dx < clipDst.right; ++dx) {
                        const int sx = static_cast<int>(
                            origSrc.left + (static_cast<int64_t>(dx - origDst.left) * origSrcW) / origDstW);
                        if (sx < 0 || sx >= src->width) continue;
                        const Point px = srcRow[sx];
                        if (checkKey && px >= keyLo && px <= keyHi) continue;
                        dstRow[dx] = px;
                    }
                }
            }
        };
        if (point == 1) copy(uint8_t{});
        else copy(uint16_t{});

        notify_if_primary_locked();
        return DD_OK;
    }

    HRESULT do_blt_fast(DWORD dwX, DWORD dwY, SurfaceState* src, LPRECT lpSrcRect, DWORD dwTrans) {
        if (!src) return DDERR_INVALIDPARAMS;
        RECT srcRc{0, 0, src->width, src->height};
        if (lpSrcRect) srcRc = *lpSrcRect;
        int64_t dstX = static_cast<int64_t>(static_cast<int32_t>(dwX));
        int64_t dstY = static_cast<int64_t>(static_cast<int32_t>(dwY));
        if (srcRc.left < 0) {
            dstX -= srcRc.left;
            srcRc.left = 0;
        }
        if (srcRc.top < 0) {
            dstY -= srcRc.top;
            srcRc.top = 0;
        }
        if (srcRc.right > src->width) srcRc.right = src->width;
        if (srcRc.bottom > src->height) srcRc.bottom = src->height;
        const int64_t w = static_cast<int64_t>(srcRc.right) - static_cast<int64_t>(srcRc.left);
        const int64_t h = static_cast<int64_t>(srcRc.bottom) - static_cast<int64_t>(srcRc.top);
        if (w <= 0 || h <= 0) return DD_OK;
        if (dstX >= width || dstY >= height || (dstX + w) <= 0 || (dstY + h) <= 0) {
            return DD_OK;
        }
        RECT dstRc{
            static_cast<LONG>(dstX),
            static_cast<LONG>(dstY),
            static_cast<LONG>(dstX + w),
            static_cast<LONG>(dstY + h),
        };
        DWORD bltFlags = 0;
        if ((dwTrans & DDBLTFAST_SRCCOLORKEY) != 0) bltFlags |= DDBLT_KEYSRC;
        return do_blt(&dstRc, src, &srcRc, bltFlags, nullptr, false);
    }

    HRESULT do_flip() {
        std::lock_guard<std::mutex> lk(mutex);
        if (backBuffer) {
            std::lock_guard<std::mutex> blk(backBuffer->mutex);
            if (dib->bytes == backBuffer->dib->bytes) dib.swap(backBuffer->dib);
        }
        notify_if_primary_locked();
        return DD_OK;
    }

    HRESULT do_get_dc(HDC* lphDC) {
        if (!lphDC) return DDERR_INVALIDPARAMS;
        if (point == 1) {
            RGBQUAD table[256];
            for (int i = 0; i < 256; ++i) table[i] = {device->colors[i].peBlue, device->colors[i].peGreen, device->colors[i].peRed, 0};
            SetDIBColorTable(dib->dc, 0, 256, table);
        }
        *lphDC = dib->dc;
        return DD_OK;
    }

    HRESULT do_release_dc(HDC hDC) {
        std::lock_guard<std::mutex> lk(mutex);
        if (hDC != dib->dc) return DDERR_GENERIC;
        GdiFlush();
        notify_if_primary_locked();
        return DD_OK;
    }
};

// Forward declarations
class DirectDraw1Impl;
class DirectDraw2Impl;
class DirectDrawSurface1Impl;

SurfaceState* unwrap_surface(IUnknown* unk) {
    if (!unk) return nullptr;
    void* raw = nullptr;
    if (SUCCEEDED(unk->QueryInterface(kIID_SurfaceInternal, &raw)) && raw) {
        return static_cast<SurfaceState*>(raw);
    }
    return nullptr;
}

class DirectDrawClipperImpl final : public IDirectDrawClipper {
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, LPVOID* ppvObj) override {
        if (!ppvObj) return E_POINTER;
        if (guid_eq(riid, kIID_IUnknown) || guid_eq(riid, kIID_IDirectDrawClipper)) {
            *ppvObj = static_cast<IDirectDrawClipper*>(this);
            AddRef();
            return S_OK;
        }
        *ppvObj = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(++m_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        const LONG r = --m_ref;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }
    HRESULT STDMETHODCALLTYPE GetClipList(LPRECT, LPRGNDATA, LPDWORD) override { return DDERR_NOCLIPLIST; }
    HRESULT STDMETHODCALLTYPE GetHWnd(HWND* lphWnd) override {
        if (!lphWnd) return DDERR_INVALIDPARAMS;
        *lphWnd = m_hwnd;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE Initialize(LPDIRECTDRAW, DWORD) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE IsClipListChanged(BOOL* lpbChanged) override {
        if (lpbChanged) *lpbChanged = FALSE;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE SetClipList(LPRGNDATA, DWORD) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE SetHWnd(DWORD, HWND hWnd) override {
        m_hwnd = hWnd;
        return DD_OK;
    }

private:
    std::atomic<LONG> m_ref{1};
    HWND m_hwnd = nullptr;
};

class DirectDrawPaletteImpl final : public IDirectDrawPalette {
public:
    DirectDrawPaletteImpl(DWORD dwFlags, LPPALETTEENTRY entries) : m_caps(dwFlags) {
        if (entries) {
            std::memcpy(m_entries, entries, sizeof(m_entries));
        }
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, LPVOID* ppvObj) override {
        if (!ppvObj) return E_POINTER;
        if (guid_eq(riid, kIID_IUnknown) || guid_eq(riid, kIID_IDirectDrawPalette)) {
            *ppvObj = static_cast<IDirectDrawPalette*>(this);
            AddRef();
            return S_OK;
        }
        *ppvObj = nullptr;
        return E_NOINTERFACE;
    }
    // On the primary surface a change of colors shows at once, without drawing anything: that is how these games fade.
    void show_on(const std::shared_ptr<SurfaceState>& primary) {
        m_primary = primary;
        std::memcpy(primary->device->colors, m_entries, sizeof(m_entries));
        primary->notify_if_primary_locked();
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(++m_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        const LONG r = --m_ref;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }
    HRESULT STDMETHODCALLTYPE GetCaps(LPDWORD lpdwCaps) override {
        if (!lpdwCaps) return DDERR_INVALIDPARAMS;
        *lpdwCaps = m_caps;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetEntries(DWORD, DWORD dwBase, DWORD dwNum, LPPALETTEENTRY lpEntries) override {
        if (!lpEntries || dwBase > 256u || dwNum > 256u - dwBase) return DDERR_INVALIDPARAMS;
        std::memcpy(lpEntries, m_entries + dwBase, dwNum * sizeof(PALETTEENTRY));
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE Initialize(LPDIRECTDRAW, DWORD, LPPALETTEENTRY) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE SetEntries(DWORD, DWORD dwStarting, DWORD dwCount, LPPALETTEENTRY lpEntries) override {
        if (!lpEntries || dwStarting > 256u || dwCount > 256u - dwStarting) return DDERR_INVALIDPARAMS;
        std::memcpy(m_entries + dwStarting, lpEntries, dwCount * sizeof(PALETTEENTRY));
        if (const auto primary = m_primary.lock()) {
            std::lock_guard<std::mutex> lk(primary->mutex);
            if (primary->palette == this) show_on(primary);
        }
        return DD_OK;
    }

private:
    std::atomic<LONG> m_ref{1};
    DWORD m_caps = 0;
    PALETTEENTRY m_entries[256]{};
    std::weak_ptr<SurfaceState> m_primary;
};

class DirectDrawSurface1Impl final : public IDirectDrawSurface3 {
public:
    explicit DirectDrawSurface1Impl(std::shared_ptr<SurfaceState> st) : m_state(std::move(st)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, LPVOID* ppvObj) override {
        if (!ppvObj) return E_POINTER;
        if (guid_eq(riid, kIID_SurfaceInternal)) {
            *ppvObj = m_state.get();
            return S_OK;
        }
        if (guid_eq(riid, kIID_IUnknown) || guid_eq(riid, kIID_IDirectDrawSurface) || guid_eq(riid, kIID_IDirectDrawSurface2) || guid_eq(riid, kIID_IDirectDrawSurface3)) {
            *ppvObj = this; // each version only adds functions after those of the one before
            AddRef();
            return S_OK;
        }
        *ppvObj = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(++m_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        const LONG r = --m_ref;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }

    HRESULT STDMETHODCALLTYPE AddAttachedSurface(LPDIRECTDRAWSURFACE3) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE AddOverlayDirtyRect(LPRECT) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE Blt(LPRECT lpDestRect, LPDIRECTDRAWSURFACE3 lpDDSrcSurface, LPRECT lpSrcRect, DWORD dwFlags, LPDDBLTFX lpDDBltFx) override {
        SurfaceState* src = unwrap_surface(lpDDSrcSurface);
        return m_state->do_blt(lpDestRect, src, lpSrcRect, dwFlags, lpDDBltFx);
    }
    HRESULT STDMETHODCALLTYPE BltBatch(LPDDBLTBATCH, DWORD, DWORD) override { return DDERR_UNSUPPORTED; }
    HRESULT STDMETHODCALLTYPE BltFast(DWORD dwX, DWORD dwY, LPDIRECTDRAWSURFACE3 lpDDSrcSurface, LPRECT lpSrcRect, DWORD dwTrans) override {
        SurfaceState* src = unwrap_surface(lpDDSrcSurface);
        return m_state->do_blt_fast(dwX, dwY, src, lpSrcRect, dwTrans);
    }
    HRESULT STDMETHODCALLTYPE DeleteAttachedSurface(DWORD, LPDIRECTDRAWSURFACE3) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE EnumAttachedSurfaces(LPVOID, LPDDENUMSURFACESCALLBACK) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE EnumOverlayZOrders(DWORD, LPVOID, LPDDENUMSURFACESCALLBACK) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE Flip(LPDIRECTDRAWSURFACE3, DWORD) override { return m_state->do_flip(); }
    HRESULT STDMETHODCALLTYPE GetAttachedSurface(LPDDSCAPS lpDDSCaps, LPDIRECTDRAWSURFACE3* lplpDDAttachedSurface) override {
        if (!lpDDSCaps || !lplpDDAttachedSurface) return DDERR_INVALIDPARAMS;
        std::lock_guard<std::mutex> lk(m_state->mutex);
        if (!m_state->backBuffer) {
            m_state->backBuffer = std::make_shared<SurfaceState>(
                m_state->device, m_state->width, m_state->height, DDSCAPS_BACKBUFFER | DDSCAPS_OFFSCREENPLAIN);
        }
        *lplpDDAttachedSurface = new DirectDrawSurface1Impl(m_state->backBuffer);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetBltStatus(DWORD) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE GetCaps(LPDDSCAPS lpDDSCaps) override {
        if (!lpDDSCaps) return DDERR_INVALIDPARAMS;
        lpDDSCaps->dwCaps = m_state->caps;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetClipper(LPDIRECTDRAWCLIPPER* lplpDDClipper) override {
        if (!lplpDDClipper) return DDERR_INVALIDPARAMS;
        std::lock_guard<std::mutex> lk(m_state->mutex);
        if (!m_state->clipper) {
            *lplpDDClipper = nullptr;
            return DDERR_NOCLIPPERATTACHED;
        }
        m_state->clipper->AddRef();
        *lplpDDClipper = m_state->clipper;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetColorKey(DWORD dwFlags, LPDDCOLORKEY lpDDColorKey) override {
        if (!lpDDColorKey) return DDERR_INVALIDPARAMS;
        std::lock_guard<std::mutex> lk(m_state->mutex);
        if ((dwFlags & DDCKEY_SRCBLT) != 0 && m_state->hasSrcColorKey) {
            *lpDDColorKey = m_state->srcColorKey;
            return DD_OK;
        }
        if ((dwFlags & DDCKEY_DESTBLT) != 0 && m_state->hasDstColorKey) {
            *lpDDColorKey = m_state->dstColorKey;
            return DD_OK;
        }
        return DDERR_NOCOLORKEY;
    }
    HRESULT STDMETHODCALLTYPE GetDC(HDC* lphDC) override { return m_state->do_get_dc(lphDC); }
    HRESULT STDMETHODCALLTYPE GetFlipStatus(DWORD) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE GetOverlayPosition(LPLONG, LPLONG) override { return DDERR_UNSUPPORTED; }
    HRESULT STDMETHODCALLTYPE GetPalette(LPDIRECTDRAWPALETTE* lplpDDPalette) override {
        if (!lplpDDPalette) return DDERR_INVALIDPARAMS;
        std::lock_guard<std::mutex> lk(m_state->mutex);
        if (!m_state->palette) {
            *lplpDDPalette = nullptr;
            return DDERR_NOPALETTEATTACHED;
        }
        m_state->palette->AddRef();
        *lplpDDPalette = m_state->palette;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetPixelFormat(LPDDPIXELFORMAT lpDDPixelFormat) override {
        if (!lpDDPixelFormat) return DDERR_INVALIDPARAMS;
        m_state->device->fill_pixel_format(*lpDDPixelFormat);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetSurfaceDesc(LPDDSURFACEDESC lpDDSurfaceDesc) override {
        if (!lpDDSurfaceDesc) return DDERR_INVALIDPARAMS;
        std::lock_guard<std::mutex> lk(m_state->mutex);
        m_state->fill_desc1(*lpDDSurfaceDesc, false);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE Initialize(LPDIRECTDRAW, LPDDSURFACEDESC) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE IsLost() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE Lock(LPRECT lpDestRect, LPDDSURFACEDESC lpDDSurfaceDesc, DWORD, HANDLE) override {
        if (!lpDDSurfaceDesc) return DDERR_INVALIDPARAMS;
        std::lock_guard<std::mutex> lk(m_state->mutex);
        m_state->fill_desc1(*lpDDSurfaceDesc, true);
        if (lpDestRect) {
            const int x = std::clamp<int>(lpDestRect->left, 0, m_state->width - 1);
            const int y = std::clamp<int>(lpDestRect->top, 0, m_state->height - 1);
            lpDDSurfaceDesc->lpSurface = m_state->dib->data() + static_cast<size_t>(y) * m_state->pitch + static_cast<size_t>(x) * m_state->point;
        }
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE ReleaseDC(HDC hDC) override { return m_state->do_release_dc(hDC); }
    HRESULT STDMETHODCALLTYPE Restore() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE SetClipper(LPDIRECTDRAWCLIPPER lpDDClipper) override {
        std::lock_guard<std::mutex> lk(m_state->mutex);
        if (lpDDClipper) lpDDClipper->AddRef();
        if (m_state->clipper) m_state->clipper->Release();
        m_state->clipper = lpDDClipper;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE SetColorKey(DWORD dwFlags, LPDDCOLORKEY lpDDColorKey) override {
        std::lock_guard<std::mutex> lk(m_state->mutex);
        if ((dwFlags & DDCKEY_SRCBLT) != 0) {
            if (lpDDColorKey) {
                m_state->srcColorKey = *lpDDColorKey;
                m_state->hasSrcColorKey = true;
            } else {
                m_state->hasSrcColorKey = false;
            }
        }
        if ((dwFlags & DDCKEY_DESTBLT) != 0) {
            if (lpDDColorKey) {
                m_state->dstColorKey = *lpDDColorKey;
                m_state->hasDstColorKey = true;
            } else {
                m_state->hasDstColorKey = false;
            }
        }
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE SetOverlayPosition(LONG, LONG) override { return DDERR_UNSUPPORTED; }
    HRESULT STDMETHODCALLTYPE SetPalette(LPDIRECTDRAWPALETTE lpDDPalette) override {
        std::lock_guard<std::mutex> lk(m_state->mutex);
        if (lpDDPalette) lpDDPalette->AddRef();
        if (m_state->palette) m_state->palette->Release();
        m_state->palette = lpDDPalette;
        if (lpDDPalette && m_state->isPrimary) static_cast<DirectDrawPaletteImpl*>(lpDDPalette)->show_on(m_state);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE Unlock(LPVOID) override {
        std::lock_guard<std::mutex> lk(m_state->mutex);
        m_state->notify_if_primary_locked();
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE UpdateOverlay(LPRECT, LPDIRECTDRAWSURFACE3, LPRECT, DWORD, LPDDOVERLAYFX) override { return DDERR_UNSUPPORTED; }
    HRESULT STDMETHODCALLTYPE UpdateOverlayDisplay(DWORD) override { return DDERR_UNSUPPORTED; }
    HRESULT STDMETHODCALLTYPE UpdateOverlayZOrder(DWORD, LPDIRECTDRAWSURFACE3) override { return DDERR_UNSUPPORTED; }
    HRESULT STDMETHODCALLTYPE GetDDInterface(LPVOID* lplpDD) override;
    HRESULT STDMETHODCALLTYPE PageLock(DWORD) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE PageUnlock(DWORD) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE SetSurfaceDesc(LPDDSURFACEDESC, DWORD) override { return DDERR_UNSUPPORTED; }

    LPDIRECTDRAWSURFACE as_surface() { return reinterpret_cast<LPDIRECTDRAWSURFACE>(static_cast<IDirectDrawSurface3*>(this)); }

private:
    std::atomic<LONG> m_ref{1};
    std::shared_ptr<SurfaceState> m_state;
};

std::shared_ptr<SurfaceState> create_surface_state(
    const std::shared_ptr<DeviceState>& dev,
    DWORD dwFlags,
    DWORD dwWidth,
    DWORD dwHeight,
    DWORD dwBackBufferCount,
    DWORD dwCaps) {
    int w = dev->displayWidth;
    int h = dev->displayHeight;
    if ((dwFlags & DDSD_WIDTH) != 0 && dwWidth > 0) w = static_cast<int>(dwWidth);
    if ((dwFlags & DDSD_HEIGHT) != 0 && dwHeight > 0) h = static_cast<int>(dwHeight);

    auto st = std::make_shared<SurfaceState>(dev, w, h, dwCaps);
    if (!st->dib->bits) return nullptr;
    if ((dwCaps & DDSCAPS_PRIMARYSURFACE) != 0 && ((dwCaps & DDSCAPS_COMPLEX) != 0 || (dwFlags & DDSD_BACKBUFFERCOUNT) != 0)) {
        st->backBufferCount = std::max<DWORD>(1u, dwBackBufferCount);
        st->backBuffer = std::make_shared<SurfaceState>(dev, w, h, DDSCAPS_BACKBUFFER | DDSCAPS_FLIP);
    }
    return st;
}

void fill_default_ddcaps(LPDDCAPS lpDriverCaps, LPDDCAPS lpHelCaps) {
    auto fill_one = [](LPDDCAPS c) {
        if (!c) return;
        const DWORD sz = c->dwSize;
        const DWORD clearSz = (sz > 0 && sz <= sizeof(DDCAPS)) ? sz : static_cast<DWORD>(sizeof(DDCAPS));
        std::memset(c, 0, clearSz);
        c->dwSize = clearSz;
        if (clearSz < offsetof(DDCAPS, ddsCaps) + sizeof(c->ddsCaps)) return;
        c->dwCaps = DDCAPS_BLT | DDCAPS_BLTCOLORFILL | DDCAPS_COLORKEY | DDCAPS_GDI | DDCAPS_CANBLTSYSMEM;
        c->dwCKeyCaps = DDCKEYCAPS_SRCBLT | DDCKEYCAPS_DESTBLT;
        c->dwVidMemTotal = 64u * 1024u * 1024u;
        c->dwVidMemFree = 64u * 1024u * 1024u;
        c->ddsCaps.dwCaps = DDSCAPS_PRIMARYSURFACE | DDSCAPS_BACKBUFFER | DDSCAPS_OFFSCREENPLAIN | DDSCAPS_FLIP | DDSCAPS_COMPLEX;
    };
    fill_one(lpDriverCaps);
    fill_one(lpHelCaps);
}

class DirectDraw2Impl final : public IDirectDraw2 {
public:
    explicit DirectDraw2Impl(std::shared_ptr<DeviceState> st) : m_state(std::move(st)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, LPVOID* ppvObj) override;
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(++m_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        const LONG r = --m_ref;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }

    HRESULT STDMETHODCALLTYPE Compact() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE CreateClipper(DWORD, LPDIRECTDRAWCLIPPER* lplpDDClipper, IUnknown*) override {
        if (!lplpDDClipper) return DDERR_INVALIDPARAMS;
        *lplpDDClipper = new DirectDrawClipperImpl();
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE CreatePalette(DWORD dwFlags, LPPALETTEENTRY lpDDColorArray, LPDIRECTDRAWPALETTE* lplpDDPalette, IUnknown*) override {
        if (!lplpDDPalette) return DDERR_INVALIDPARAMS;
        *lplpDDPalette = new DirectDrawPaletteImpl(dwFlags, lpDDColorArray);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE CreateSurface(LPDDSURFACEDESC lpDDSurfaceDesc, LPDIRECTDRAWSURFACE* lplpDDSurface, IUnknown*) override {
        if (!lpDDSurfaceDesc || !lplpDDSurface) return DDERR_INVALIDPARAMS;
        auto st = create_surface_state(
            m_state, lpDDSurfaceDesc->dwFlags, lpDDSurfaceDesc->dwWidth, lpDDSurfaceDesc->dwHeight,
            lpDDSurfaceDesc->dwBackBufferCount, lpDDSurfaceDesc->ddsCaps.dwCaps);
        if (!st) return DDERR_OUTOFMEMORY;
        *lplpDDSurface = (new DirectDrawSurface1Impl(std::move(st)))->as_surface();
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE DuplicateSurface(LPDIRECTDRAWSURFACE lpDDSurface, LPDIRECTDRAWSURFACE* lplpDupDDSurface) override {
        if (!lpDDSurface || !lplpDupDDSurface) return DDERR_INVALIDPARAMS;
        lpDDSurface->AddRef();
        *lplpDupDDSurface = lpDDSurface;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE EnumDisplayModes(DWORD, LPDDSURFACEDESC, LPVOID lpContext, LPDDENUMMODESCALLBACK lpEnumModesCallback) override {
        if (!lpEnumModesCallback) return DDERR_INVALIDPARAMS;
        DDSURFACEDESC mode{};
        mode.dwSize = sizeof(DDSURFACEDESC);
        mode.dwFlags = DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT | DDSD_PITCH;
        mode.dwWidth = 640;
        mode.dwHeight = 480;
        mode.lPitch = 1280;
        m_state->fill_pixel_format(mode.ddpfPixelFormat);
        lpEnumModesCallback(&mode, lpContext);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE EnumSurfaces(DWORD, LPDDSURFACEDESC, LPVOID, LPDDENUMSURFACESCALLBACK) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE FlipToGDISurface() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE GetCaps(LPDDCAPS lpDDDriverCaps, LPDDCAPS lpDDHELCaps) override {
        fill_default_ddcaps(lpDDDriverCaps, lpDDHELCaps);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetDisplayMode(LPDDSURFACEDESC lpDDSurfaceDesc) override {
        if (!lpDDSurfaceDesc) return DDERR_INVALIDPARAMS;
        std::memset(lpDDSurfaceDesc, 0, sizeof(DDSURFACEDESC));
        lpDDSurfaceDesc->dwSize = sizeof(DDSURFACEDESC);
        lpDDSurfaceDesc->dwFlags = DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT | DDSD_PITCH;
        lpDDSurfaceDesc->dwWidth = static_cast<DWORD>(m_state->displayWidth);
        lpDDSurfaceDesc->dwHeight = static_cast<DWORD>(m_state->displayHeight);
        lpDDSurfaceDesc->lPitch = m_state->displayWidth * m_state->displayBpp / 8;
        m_state->fill_pixel_format(lpDDSurfaceDesc->ddpfPixelFormat);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetFourCCCodes(LPDWORD lpNumCodes, LPDWORD) override {
        if (lpNumCodes) *lpNumCodes = 0;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetGDISurface(LPDIRECTDRAWSURFACE*) override { return DDERR_NOTFOUND; }
    HRESULT STDMETHODCALLTYPE GetMonitorFrequency(LPDWORD lpdwFrequency) override {
        if (lpdwFrequency) *lpdwFrequency = 60u;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetScanLine(LPDWORD lpdwScanLine) override {
        if (lpdwScanLine) *lpdwScanLine = 0u;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetVerticalBlankStatus(LPBOOL lpbIsInVB) override {
        if (lpbIsInVB) *lpbIsInVB = TRUE;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE Initialize(GUID*) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE RestoreDisplayMode() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE SetCooperativeLevel(HWND hWnd, DWORD) override {
        if (m_state->callbacks.onCooperativeHwnd && hWnd) m_state->callbacks.onCooperativeHwnd(hWnd);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE SetDisplayMode(DWORD dwWidth, DWORD dwHeight, DWORD dwBPP, DWORD, DWORD) override {
        m_state->displayWidth = (dwWidth > 0) ? static_cast<int>(dwWidth) : 640;
        m_state->displayHeight = (dwHeight > 0) ? static_cast<int>(dwHeight) : 480;
        g_displayBits = m_state->displayBpp = (dwBPP > 0) ? static_cast<int>(dwBPP) : 16;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE WaitForVerticalBlank(DWORD, HANDLE) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE GetAvailableVidMem(LPDDSCAPS, LPDWORD lpdwTotal, LPDWORD lpdwFree) override {
        if (lpdwTotal) *lpdwTotal = 64u * 1024u * 1024u;
        if (lpdwFree) *lpdwFree = 64u * 1024u * 1024u;
        return DD_OK;
    }

private:
    std::atomic<LONG> m_ref{1};
    std::shared_ptr<DeviceState> m_state;
};

class DirectDraw1Impl final : public IDirectDraw {
public:
    explicit DirectDraw1Impl(std::shared_ptr<DeviceState> st) : m_state(std::move(st)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, LPVOID* ppvObj) override;
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(++m_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        const LONG r = --m_ref;
        if (r == 0) delete this;
        return static_cast<ULONG>(r);
    }

    HRESULT STDMETHODCALLTYPE Compact() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE CreateClipper(DWORD, LPDIRECTDRAWCLIPPER* lplpDDClipper, IUnknown*) override {
        if (!lplpDDClipper) return DDERR_INVALIDPARAMS;
        *lplpDDClipper = new DirectDrawClipperImpl();
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE CreatePalette(DWORD dwFlags, LPPALETTEENTRY lpDDColorArray, LPDIRECTDRAWPALETTE* lplpDDPalette, IUnknown*) override {
        if (!lplpDDPalette) return DDERR_INVALIDPARAMS;
        *lplpDDPalette = new DirectDrawPaletteImpl(dwFlags, lpDDColorArray);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE CreateSurface(LPDDSURFACEDESC lpDDSurfaceDesc, LPDIRECTDRAWSURFACE* lplpDDSurface, IUnknown*) override {
        if (!lpDDSurfaceDesc || !lplpDDSurface) return DDERR_INVALIDPARAMS;
        auto st = create_surface_state(
            m_state, lpDDSurfaceDesc->dwFlags, lpDDSurfaceDesc->dwWidth, lpDDSurfaceDesc->dwHeight,
            lpDDSurfaceDesc->dwBackBufferCount, lpDDSurfaceDesc->ddsCaps.dwCaps);
        if (!st) return DDERR_OUTOFMEMORY;
        *lplpDDSurface = (new DirectDrawSurface1Impl(std::move(st)))->as_surface();
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE DuplicateSurface(LPDIRECTDRAWSURFACE lpDDSurface, LPDIRECTDRAWSURFACE* lplpDupDDSurface) override {
        if (!lpDDSurface || !lplpDupDDSurface) return DDERR_INVALIDPARAMS;
        lpDDSurface->AddRef();
        *lplpDupDDSurface = lpDDSurface;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE EnumDisplayModes(DWORD, LPDDSURFACEDESC, LPVOID lpContext, LPDDENUMMODESCALLBACK lpEnumModesCallback) override {
        if (!lpEnumModesCallback) return DDERR_INVALIDPARAMS;
        DDSURFACEDESC mode{};
        mode.dwSize = sizeof(DDSURFACEDESC);
        mode.dwFlags = DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT | DDSD_PITCH;
        mode.dwWidth = 640;
        mode.dwHeight = 480;
        mode.lPitch = 1280;
        m_state->fill_pixel_format(mode.ddpfPixelFormat);
        lpEnumModesCallback(&mode, lpContext);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE EnumSurfaces(DWORD, LPDDSURFACEDESC, LPVOID, LPDDENUMSURFACESCALLBACK) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE FlipToGDISurface() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE GetCaps(LPDDCAPS lpDDDriverCaps, LPDDCAPS lpDDHELCaps) override {
        fill_default_ddcaps(lpDDDriverCaps, lpDDHELCaps);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetDisplayMode(LPDDSURFACEDESC lpDDSurfaceDesc) override {
        if (!lpDDSurfaceDesc) return DDERR_INVALIDPARAMS;
        std::memset(lpDDSurfaceDesc, 0, sizeof(DDSURFACEDESC));
        lpDDSurfaceDesc->dwSize = sizeof(DDSURFACEDESC);
        lpDDSurfaceDesc->dwFlags = DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT | DDSD_PITCH;
        lpDDSurfaceDesc->dwWidth = static_cast<DWORD>(m_state->displayWidth);
        lpDDSurfaceDesc->dwHeight = static_cast<DWORD>(m_state->displayHeight);
        lpDDSurfaceDesc->lPitch = m_state->displayWidth * m_state->displayBpp / 8;
        m_state->fill_pixel_format(lpDDSurfaceDesc->ddpfPixelFormat);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetFourCCCodes(LPDWORD lpNumCodes, LPDWORD) override {
        if (lpNumCodes) *lpNumCodes = 0;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetGDISurface(LPDIRECTDRAWSURFACE*) override { return DDERR_NOTFOUND; }
    HRESULT STDMETHODCALLTYPE GetMonitorFrequency(LPDWORD lpdwFrequency) override {
        if (lpdwFrequency) *lpdwFrequency = 60u;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetScanLine(LPDWORD lpdwScanLine) override {
        if (lpdwScanLine) *lpdwScanLine = 0u;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE GetVerticalBlankStatus(LPBOOL lpbIsInVB) override {
        if (lpbIsInVB) *lpbIsInVB = TRUE;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE Initialize(GUID*) override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE RestoreDisplayMode() override { return DD_OK; }
    HRESULT STDMETHODCALLTYPE SetCooperativeLevel(HWND hWnd, DWORD) override {
        if (m_state->callbacks.onCooperativeHwnd && hWnd) m_state->callbacks.onCooperativeHwnd(hWnd);
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE SetDisplayMode(DWORD dwWidth, DWORD dwHeight, DWORD dwBPP) override {
        m_state->displayWidth = (dwWidth > 0) ? static_cast<int>(dwWidth) : 640;
        m_state->displayHeight = (dwHeight > 0) ? static_cast<int>(dwHeight) : 480;
        g_displayBits = m_state->displayBpp = (dwBPP > 0) ? static_cast<int>(dwBPP) : 16;
        return DD_OK;
    }
    HRESULT STDMETHODCALLTYPE WaitForVerticalBlank(DWORD, HANDLE) override { return DD_OK; }

private:
    std::atomic<LONG> m_ref{1};
    std::shared_ptr<DeviceState> m_state;
};

HRESULT STDMETHODCALLTYPE DirectDrawSurface1Impl::GetDDInterface(LPVOID* lplpDD) {
    if (!lplpDD) return DDERR_INVALIDPARAMS;
    *lplpDD = new DirectDraw1Impl(m_state->device);
    return DD_OK;
}

HRESULT STDMETHODCALLTYPE DirectDraw1Impl::QueryInterface(REFIID riid, LPVOID* ppvObj) {
    if (!ppvObj) return E_POINTER;
    if (guid_eq(riid, kIID_IUnknown) || guid_eq(riid, kIID_IDirectDraw)) {
        *ppvObj = static_cast<IDirectDraw*>(this);
        AddRef();
        return S_OK;
    }
    if (guid_eq(riid, kIID_IDirectDraw2)) {
        *ppvObj = new DirectDraw2Impl(m_state);
        return S_OK;
    }
    *ppvObj = nullptr;
    return E_NOINTERFACE;
}

HRESULT STDMETHODCALLTYPE DirectDraw2Impl::QueryInterface(REFIID riid, LPVOID* ppvObj) {
    if (!ppvObj) return E_POINTER;
    if (guid_eq(riid, kIID_IUnknown) || guid_eq(riid, kIID_IDirectDraw2)) {
        *ppvObj = static_cast<IDirectDraw2*>(this);
        AddRef();
        return S_OK;
    }
    if (guid_eq(riid, kIID_IDirectDraw)) {
        *ppvObj = new DirectDraw1Impl(m_state);
        return S_OK;
    }
    *ppvObj = nullptr;
    return E_NOINTERFACE;
}

} // namespace

SurfacePoints surface_points(void* surface) {
    const SurfaceState* s = unwrap_surface(static_cast<IUnknown*>(surface));
    return s ? SurfacePoints{s->dib->data(), s->pitch, s->width, s->height} : SurfacePoints{};
}

void fill_ddpixelformat(DDPIXELFORMAT& outPf) {
    std::memset(&outPf, 0, sizeof(DDPIXELFORMAT));
    outPf.dwSize = sizeof(DDPIXELFORMAT);
    outPf.dwFlags = DDPF_RGB;
    outPf.dwRGBBitCount = 16;
    outPf.dwRBitMask = 0xF800u;
    outPf.dwGBitMask = 0x07E0u;
    outPf.dwBBitMask = 0x001Fu;
    outPf.dwRGBAlphaBitMask = 0u;
}

HRESULT create_ddraw_proxy(const DirectDrawCallbacks& callbacks, void** outDirectDraw) {
    if (!outDirectDraw) return DDERR_INVALIDPARAMS;
    auto dev = std::make_shared<DeviceState>();
    dev->callbacks = callbacks;
    *outDirectDraw = static_cast<IDirectDraw*>(new DirectDraw1Impl(std::move(dev)));
    return DD_OK;
}

} // namespace mod
