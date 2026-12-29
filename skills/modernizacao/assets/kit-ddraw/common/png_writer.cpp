#include "png_writer.h"

#include <windows.h>
#include <wincodec.h>
#include <wrl/client.h>

namespace mod {

bool save_png(const std::wstring& path, int width, int height, const uint8_t* bgra8) {
    using Microsoft::WRL::ComPtr;
    const std::wstring temp = path + L".tmp";
    const bool com = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
    const bool written = [&] {
        ComPtr<IWICImagingFactory> make;
        ComPtr<IWICStream> file;
        ComPtr<IWICBitmapEncoder> png;
        ComPtr<IWICBitmapFrameEncode> frame;
        ComPtr<IWICBitmap> all;
        const UINT w = static_cast<UINT>(width), h = static_cast<UINT>(height);
        WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
        return SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&make))) && SUCCEEDED(make->CreateStream(&file)) &&
               SUCCEEDED(file->InitializeFromFilename(temp.c_str(), GENERIC_WRITE)) && SUCCEEDED(make->CreateEncoder(GUID_ContainerFormatPng, nullptr, &png)) &&
               SUCCEEDED(png->Initialize(file.Get(), WICBitmapEncoderNoCache)) && SUCCEEDED(png->CreateNewFrame(&frame, nullptr)) && SUCCEEDED(frame->Initialize(nullptr)) &&
               SUCCEEDED(frame->SetSize(w, h)) && SUCCEEDED(frame->SetPixelFormat(&format)) &&
               SUCCEEDED(make->CreateBitmapFromMemory(w, h, GUID_WICPixelFormat32bppBGR, w * 4, w * h * 4, const_cast<BYTE*>(bgra8), &all)) &&
               SUCCEEDED(frame->WriteSource(all.Get(), nullptr)) && SUCCEEDED(frame->Commit()) && SUCCEEDED(png->Commit());
    }();
    if (com) CoUninitialize();
    if (written && MoveFileExW(temp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING)) return true;
    DeleteFileW(temp.c_str());
    return false;
}

} // namespace mod
