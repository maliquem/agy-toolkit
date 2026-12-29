"""Diferença entre dois arquivos como trechos copiados do original + bytes novos (não leva conteúdo do jogo no instalador).

Formato: repetição de u32 tamanho novo, bytes novos, u32 posição no original, u32 tamanho copiado.
Autoteste: python delta.py
"""
import struct


def make(old, new):
    B = max(32, len(old) >> 21)                         # trecho igual menor que isso vai como bytes novos; cresce com o arquivo para o índice caber na memória
    assert max(len(old), len(new)) < 1 << 31, "arquivo de 2 GB ou mais: dividir por dentro do pacote do jogo"
    where = {}
    for i in range(0, len(old) - B + 1, B):
        where.setdefault(old[i:i + B], i)
    out, i, lit, n = bytearray(), 0, 0, len(new)

    def emit(end, off, size):
        nonlocal lit
        out.extend(struct.pack("<I", end - lit) + new[lit:end] + struct.pack("<2I", off, size))
        lit = end + size

    shift = 0                                           # deslocamento do último trecho: quase sempre continua valendo
    while i + B <= n:
        o = i + shift
        if not (0 <= o and old[o:o + B] == new[i:i + B]):
            o = where.get(new[i:i + B])
            if o is None:
                i += 1
                continue
        while i > lit and o and old[o - 1] == new[i - 1]:
            i, o = i - 1, o - 1
        k = B
        while old[o + k:o + k + 65536] == new[i + k:i + k + 65536] and i + k + 65536 <= n and o + k + 65536 <= len(old):
            k += 65536
        while i + k < n and o + k < len(old) and old[o + k] == new[i + k]:
            k += 1
        emit(i, o, k)
        shift, i = o - i, i + k
    if lit < n:
        emit(n, 0, 0)
    return bytes(out)


def apply(old, d):
    out, p = bytearray(), 0
    while p < len(d):
        n, = struct.unpack_from("<I", d, p)
        out += d[p + 4:p + 4 + n]
        o, k = struct.unpack_from("<2I", d, p + 4 + n)
        out += old[o:o + k]
        p += 12 + n
    return bytes(out)


if __name__ == "__main__":
    import random
    r = random.Random(1)
    a = r.randbytes(300000)
    b = a[:1000] + b"xyz" + a[1000:90000] + r.randbytes(500) + a[150000:] + a[:5000]
    for x, y in ((a, b), (b"", a[:99]), (a, b""), (a, a), (a[:10], a[:20])):
        assert apply(x, make(x, y)) == y
    assert len(make(a, b)) < 800
    print("ok")
