"""Silencia no mixer do Windows só o processo indicado (COM puro, sem dependências).

python mudo.py    autoteste: lista as sessões de som sem mudar nada
"""
import ctypes as C
import uuid

ole = C.OleDLL("ole32")


def guid(s):
    return (C.c_byte * 16).from_buffer_copy(uuid.UUID(s).bytes_le)


def call(obj, slot, *args, types=()):
    vt = C.cast(obj, C.POINTER(C.POINTER(C.c_void_p)))[0]
    return C.WINFUNCTYPE(C.HRESULT, C.c_void_p, *types)(vt[slot])(obj, *args)


def get(obj, slot, *args, types=()):
    p = C.c_void_p()
    call(obj, slot, *args, C.byref(p), types=(*types, C.c_void_p))
    return p


def release(*objs):
    for o in objs:
        C.WINFUNCTYPE(C.c_ulong, C.c_void_p)(C.cast(o, C.POINTER(C.POINTER(C.c_void_p)))[0][2])(o)


def mute(pid=None):
    """Silencia as sessões do pid; sem pid, só devolve os processos com som."""
    ole.CoInitializeEx(None, 0)
    en = C.c_void_p()
    ole.CoCreateInstance(guid("BCDE0395-E52F-467C-8E3D-C4579291692E"), None, 23, guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), C.byref(en))
    dev = get(en, 4, 0, 1, types=(C.c_int, C.c_int))                       # GetDefaultAudioEndpoint(render, multimedia)
    mgr = get(dev, 3, guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), 23, None, types=(C.c_void_p, C.c_uint, C.c_void_p))
    lst = get(mgr, 5)                                                      # GetSessionEnumerator
    n, found = C.c_int(), []
    call(lst, 3, C.byref(n), types=(C.c_void_p,))
    for i in range(n.value):
        s = get(lst, 4, i, types=(C.c_int,))
        s2 = get(s, 0, guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), types=(C.c_void_p,))
        p = C.c_uint()
        call(s2, 14, C.byref(p), types=(C.c_void_p,))                      # GetProcessId
        found.append(p.value)
        if pid and p.value == pid:
            vol = get(s, 0, guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), types=(C.c_void_p,))
            call(vol, 5, 1, None, types=(C.c_int, C.c_void_p))             # SetMute
            release(vol)
        release(s2, s)
    release(lst, mgr, dev, en)
    return found


if __name__ == "__main__":
    print("processos com sessão de som:", mute())
