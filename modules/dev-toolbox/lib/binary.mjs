import fs from 'node:fs';
import path from 'node:path';

function detectMagic(fd, fileSize) {
  const head = Buffer.alloc(Math.min(64, fileSize));
  if (head.length > 0) fs.readSync(fd, head, 0, head.length, 0);

  if (head.length >= 4) {
    if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
      const bits = head[4] === 2 ? 'ELF64' : 'ELF32';
      const endian = head[5] === 2 ? 'BE' : 'LE';
      return `${bits} (${endian})`;
    }
    if (head.subarray(0, 4).toString('ascii') === 'TIM2') return 'PS2 TIM2 Texture';
    if (head[0] === 0x10 && head[1] === 0x00 && head[2] === 0x00 && head[3] === 0x00 && fileSize >= 20) {
      const flags = head.readUInt32LE(4);
      if ((flags & ~0xf) === 0) return `PS1 TIM Texture (bpp_flag=${flags & 7}, clut=${flags & 8 ? 1 : 0})`;
    }
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'PNG Image';
    if (head.subarray(0, 4).toString('ascii') === 'RIFF') {
      const sub = head.length >= 12 ? head.subarray(8, 12).toString('ascii') : '';
      return `RIFF/${sub}`;
    }
    if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return 'ZIP Archive';
  }

  for (const [off, label] of [
    [0x8001, 'ISO9660 (2048 bytes/sector)'],
    [0x9319, 'PS1/CD Mode2/2352 BIN (CD001)'],
  ]) {
    if (fileSize > off + 5) {
      const sig = Buffer.alloc(5);
      fs.readSync(fd, sig, 0, 5, off);
      if (sig.toString('ascii') === 'CD001') return label;
    }
  }
  return 'raw/binary';
}

function formatHexdump(buf, baseOffset) {
  const lines = [];
  for (let i = 0; i < buf.length; i += 16) {
    const slice = buf.subarray(i, Math.min(i + 16, buf.length));
    const addr = (baseOffset + i).toString(16).padStart(8, '0');
    const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    const ascii = Array.from(slice, (b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${addr}  ${hex}  |${ascii}|`);
  }
  return lines.join('\n');
}

/**
 * Unpacks Python-style (`<4I2H`, `=I4xH`, `>2f4B`) or comma-separated types (`u32le,u16le,f32le`).
 * Rejects invalid tokens and throws on truncated buffers rather than shifting subsequent reads.
 */
export function unpackStruct(buf, spec) {
  const s = String(spec || '').trim();
  if (!s) return null;

  const values = [];
  let pos = 0;

  if (/^[<>!@=]?(?:\d*[BbHhIiQqfdx])+$/.test(s)) {
    const be = s[0] === '>' || s[0] === '!';
    const body = /^[<>!@=]/.test(s) ? s.slice(1) : s;
    const sizes = { x: 1, B: 1, b: 1, H: 2, h: 2, I: 4, i: 4, Q: 8, q: 8, f: 4, d: 8 };
    const tokenRe = /(\d*)([BbHhIiQqfdx])/g;
    let m;
    while ((m = tokenRe.exec(body)) !== null) {
      const count = m[1] ? Number(m[1]) : 1;
      const code = m[2];
      const sz = sizes[code];
      for (let k = 0; k < count; k++) {
        if (pos + sz > buf.length) {
          throw new Error(`Buffer insuficiente para campo '${code}' no offset ${pos} (buffer=${buf.length} bytes).`);
        }
        if (code === 'x') { pos += 1; continue; }
        if (code === 'B') values.push(buf.readUInt8(pos));
        else if (code === 'b') values.push(buf.readInt8(pos));
        else if (code === 'H') values.push(be ? buf.readUInt16BE(pos) : buf.readUInt16LE(pos));
        else if (code === 'h') values.push(be ? buf.readInt16BE(pos) : buf.readInt16LE(pos));
        else if (code === 'I') values.push(be ? buf.readUInt32BE(pos) : buf.readUInt32LE(pos));
        else if (code === 'i') values.push(be ? buf.readInt32BE(pos) : buf.readInt32LE(pos));
        else if (code === 'Q') values.push(String(be ? buf.readBigUInt64BE(pos) : buf.readBigUInt64LE(pos)));
        else if (code === 'q') values.push(String(be ? buf.readBigInt64BE(pos) : buf.readBigInt64LE(pos)));
        else if (code === 'f') values.push(Number((be ? buf.readFloatBE(pos) : buf.readFloatLE(pos)).toPrecision(7)));
        else if (code === 'd') values.push(be ? buf.readDoubleBE(pos) : buf.readDoubleLE(pos));
        pos += sz;
      }
    }
    return { spec: s, bytesRead: pos, values };
  }

  for (const rawTok of s.split(/[,\s]+/).filter(Boolean)) {
    const t = rawTok.toLowerCase();
    if (t === 'u8' && pos + 1 <= buf.length) { values.push(buf.readUInt8(pos)); pos += 1; }
    else if (t === 'i8' && pos + 1 <= buf.length) { values.push(buf.readInt8(pos)); pos += 1; }
    else if ((t === 'u16' || t === 'u16le') && pos + 2 <= buf.length) { values.push(buf.readUInt16LE(pos)); pos += 2; }
    else if (t === 'u16be' && pos + 2 <= buf.length) { values.push(buf.readUInt16BE(pos)); pos += 2; }
    else if ((t === 'i16' || t === 'i16le') && pos + 2 <= buf.length) { values.push(buf.readInt16LE(pos)); pos += 2; }
    else if (t === 'i16be' && pos + 2 <= buf.length) { values.push(buf.readInt16BE(pos)); pos += 2; }
    else if ((t === 'u32' || t === 'u32le') && pos + 4 <= buf.length) { values.push(buf.readUInt32LE(pos)); pos += 4; }
    else if (t === 'u32be' && pos + 4 <= buf.length) { values.push(buf.readUInt32BE(pos)); pos += 4; }
    else if ((t === 'i32' || t === 'i32le') && pos + 4 <= buf.length) { values.push(buf.readInt32LE(pos)); pos += 4; }
    else if (t === 'i32be' && pos + 4 <= buf.length) { values.push(buf.readInt32BE(pos)); pos += 4; }
    else if ((t === 'f32' || t === 'f32le') && pos + 4 <= buf.length) { values.push(Number(buf.readFloatLE(pos).toPrecision(7))); pos += 4; }
    else if (t === 'f32be' && pos + 4 <= buf.length) { values.push(Number(buf.readFloatBE(pos).toPrecision(7))); pos += 4; }
    else throw new Error(`Tipo struct não suportado ou fim do buffer em: "${rawTok}"`);
  }
  return { spec: s, bytesRead: pos, values };
}

export function parseHexPattern(hexStr) {
  const tokens = String(hexStr || '').trim().split(/[\s,:-]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('`findHex` está vazio.');
  }
  const clean = tokens.map((tok) => tok.replace(/^0x/i, '')).join('');
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error(`\`findHex\` inválido (use bytes hexadecimais pares, ex: "54 49 4D 32" ou "0x54 0x49"): "${hexStr}"`);
  }
  return Buffer.from(clean, 'hex');
}

let sjisCodes = null;

/** Node only decodes Shift-JIS, so the table to encode comes from decoding every code once. */
export function encodeText(text, encoding = 'utf8') {
  const enc = String(encoding).toLowerCase();
  if (enc === 'utf16le') return Buffer.from(text, 'utf16le');
  if (enc !== 'shift-jis') return Buffer.from(text, 'utf8');
  if (!sjisCodes) {
    sjisCodes = new Map();
    const decoder = new TextDecoder('shift-jis');
    const add = (bytes) => {
      const char = decoder.decode(Uint8Array.from(bytes));
      if (!char.includes('\uFFFD') && [...char].length === 1 && !sjisCodes.has(char)) sjisCodes.set(char, bytes);
    };
    for (let b = 0; b < 256; b++) add([b]);
    for (let hi = 0x81; hi <= 0xfc; hi++) for (let lo = 0x40; lo <= 0xfc; lo++) add([hi, lo]);
  }
  return Buffer.from([...text].flatMap((char) => {
    const bytes = sjisCodes.get(char);
    if (!bytes) throw new Error(`"${char}" não existe em Shift-JIS.`);
    return bytes;
  }));
}

function searchBytes(fd, fileSize, needle, startOffset, maxHits, maxScanBytes) {
  const hits = [];
  const chunkSize = 1024 * 1024;
  const endOffset = Math.min(fileSize, startOffset + maxScanBytes);
  const overlap = Math.max(0, needle.length - 1);
  let pos = startOffset;

  while (pos < endOffset && hits.length < maxHits) {
    const toRead = Math.min(chunkSize, endOffset - pos);
    const buf = Buffer.allocUnsafe(toRead);
    const n = fs.readSync(fd, buf, 0, toRead, pos);
    if (n <= 0) break;
    const view = buf.subarray(0, n);
    let idx = 0;
    while (hits.length < maxHits) {
      const found = view.indexOf(needle, idx);
      if (found === -1) break;
      const absOff = pos + found;
      hits.push(`0x${absOff.toString(16)}`);
      idx = found + 1;
    }
    if (pos + n >= endOffset) break;
    pos += Math.max(1, n - overlap);
  }
  return {
    hits,
    scanEndOffset: `0x${endOffset.toString(16)}`,
    scanTruncated: endOffset < fileSize,
  };
}

function extractStrings(buf, baseOffset, encoding, minLen, maxHits) {
  const enc = String(encoding || 'ascii').toLowerCase();
  const results = [];

  if (enc === 'shift-jis' || enc === 'sjis') {
    const decoder = new TextDecoder('shift-jis', { fatal: false });
    let i = 0;
    while (i < buf.length && results.length < maxHits) {
      const start = i;
      while (i < buf.length) {
        const b = buf[i];
        if ((b >= 0x20 && b <= 0x7e) || (b >= 0xa1 && b <= 0xdf)) {
          i += 1;
        } else if (
          ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xef)) &&
          i + 1 < buf.length &&
          ((buf[i + 1] >= 0x40 && buf[i + 1] <= 0x7e) || (buf[i + 1] >= 0x80 && buf[i + 1] <= 0xfc))
        ) {
          i += 2;
        } else {
          break;
        }
      }
      if (i - start >= minLen) {
        const text = decoder.decode(buf.subarray(start, i)).trim();
        if (text.length >= Math.min(minLen, 2) && !text.includes('\uFFFD')) {
          results.push({ offset: `0x${(baseOffset + start).toString(16)}`, text: text.slice(0, 120) });
        }
      }
      i = Math.max(i + 1, start + 1);
    }
    return results;
  }

  let start = -1;
  for (let i = 0; i <= buf.length && results.length < maxHits; i++) {
    const b = i < buf.length ? buf[i] : 0;
    const printable = enc === 'utf8' || enc === 'utf-8' ? b >= 0x20 && b !== 0x7f : b >= 0x20 && b <= 0x7e;
    if (printable) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      if (i - start >= minLen) {
        const text = buf.subarray(start, i).toString(enc === 'utf8' || enc === 'utf-8' ? 'utf8' : 'ascii');
        results.push({ offset: `0x${(baseOffset + start).toString(16)}`, text: text.slice(0, 120) });
      }
      start = -1;
    }
  }
  return results;
}

export function binInspect(args = {}) {
  const rawPath = String(args.path || '').trim();
  if (!rawPath || !path.isAbsolute(rawPath)) {
    throw new Error('Informe um caminho absoluto em `path`.');
  }
  const resolved = path.resolve(rawPath);
  const st = fs.statSync(resolved);
  if (!st.isFile()) throw new Error(`Não é arquivo: ${resolved}`);

  const parseNum = (v, def) => {
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v.trim())) return parseInt(v.trim(), 16);
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : def;
  };

  const offset = Math.min(st.size, parseNum(args.offset, 0));
  const length = Math.max(0, Math.min(2048, parseNum(args.length, 256)));
  const maxHits = Math.max(1, Math.min(60, parseNum(args.maxHits, 25)));

  const fd = fs.openSync(resolved, 'r');
  try {
    const magic = detectMagic(fd, st.size);
    const result = {
      path: resolved,
      sizeBytes: st.size,
      magic,
      offset: `0x${offset.toString(16)}`,
    };

    const readLen = Math.min(length, Math.max(0, st.size - offset));
    const slice = Buffer.allocUnsafe(readLen);
    if (readLen > 0) fs.readSync(fd, slice, 0, readLen, offset);

    const count = Math.min(200, parseNum(args.count, 0));
    if (args.struct && count > 1) {
      // Size of one record: unpack once over zeros, then read the whole table.
      const size = unpackStruct(Buffer.alloc(4096), args.struct).bytesRead;
      const stride = parseNum(args.stride, 0) || size;
      if (stride < size) throw new Error(`\`stride\` (${stride}) menor que o registro (${size} bytes).`);
      const table = Buffer.alloc(Math.min(st.size - offset, stride * (count - 1) + size));
      fs.readSync(fd, table, 0, table.length, offset);
      const fits = Math.min(count, Math.floor((table.length - size) / stride) + 1);
      const records = Array.from({ length: Math.max(0, fits) }, (_, i) => unpackStruct(table.subarray(i * stride), args.struct).values);
      result.struct = { spec: args.struct, recordBytes: size, stride, records };
      if (records.length < count) result.struct.endOfFile = true;
    } else if (args.struct) {
      result.struct = unpackStruct(slice, args.struct);
    }

    const list = (v) => (v === undefined || v === null || v === '' ? [] : [v].flat().map(String));
    const needles = [
      ...list(args.findHex).map((label) => ({ label, bytes: parseHexPattern(label) })),
      ...list(args.findText).map((label) => ({ label, bytes: encodeText(label, args.encoding) })),
    ];
    if (needles.length) {
      const scanCap = Math.min(64 * 1024 * 1024, parseNum(args.scanBytes, 32 * 1024 * 1024));
      const found = needles.map((n) => ({ ...n, ...searchBytes(fd, st.size, n.bytes, offset, maxHits, scanCap) }));
      if (found.length === 1) result.hexHits = found[0].hits;
      else result.hits = Object.fromEntries(found.map((f) => [f.label, f.hits]));
      result.hexScanEndOffset = found[0].scanEndOffset;
      result.hexScanTruncated = found[0].scanTruncated;
    }

    if (args.strings) {
      const strScan = Math.min(256 * 1024, Math.max(readLen, parseNum(args.scanBytes, 65536)), Math.max(0, st.size - offset));
      const strBuf = Buffer.allocUnsafe(strScan);
      if (strScan > 0) fs.readSync(fd, strBuf, 0, strScan, offset);
      const enc = typeof args.strings === 'string' ? args.strings : 'ascii';
      result.strings = extractStrings(strBuf, offset, enc, Math.max(2, parseNum(args.minLen, 4)), maxHits);
      result.stringsScanEndOffset = `0x${(offset + strScan).toString(16)}`;
      result.stringsScanTruncated = offset + strScan < st.size;
    }

    const wantHexdump = args.hexdump === true || (args.hexdump !== false && !needles.length && !args.strings && !(args.struct && count > 1));
    if (wantHexdump) {
      const dumpLimit = args.hexdump === true ? slice.length : Math.min(slice.length, 512);
      result.hexdump = formatHexdump(slice.subarray(0, dumpLimit), offset);
    }

    return result;
  } finally {
    fs.closeSync(fd);
  }
}
