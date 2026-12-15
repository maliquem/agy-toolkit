import fs from 'node:fs';
import path from 'node:path';

const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 200;
const MAX_OUTPUT_CHARS = 12_000;
const MAX_CELL_CHARS = 300;
const MAX_AUTO_COLUMNS = 40;
const has = (obj, key) => obj !== null && typeof obj === 'object' && Object.hasOwn(obj, key);

/** Delimited text with quoted fields, same rules as Python's csv.DictReader. */
export function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell === '' && !started) { quoted = true; started = true; }
    else if (c === delimiter) { row.push(cell); cell = ''; started = false; }
    else if (c === '\n') {
      row.push(cell.endsWith('\r') ? cell.slice(0, -1) : cell);
      rows.push(row);
      row = []; cell = ''; started = false;
    } else cell += c;
  }
  if (cell !== '' || started || row.length) { row.push(cell); rows.push(row); }
  const lines = rows.filter((r) => r.length > 1 || r[0] !== '');
  const header = lines.shift() || [];
  return lines.map((r) => Object.fromEntries(header.map((name, i) => [name, r[i] ?? null])));
}

function parseLines(text) {
  return text.split(/\r?\n/).flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch (err) {
      throw new Error(`linha ${i + 1}: ${err.message}`);
    }
  });
}

export function loadData(file) {
  const raw = fs.readFileSync(file);
  // Windows PowerShell's Out-File and ">" write UTF-16LE.
  const text = raw.toString(raw[0] === 0xff && raw[1] === 0xfe ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  const ext = path.extname(file).toLowerCase();
  try {
    if (ext === '.tsv') return parseDelimited(text, '\t');
    if (ext === '.csv') {
      const [header] = text.split('\n', 1);
      return parseDelimited(text, header.includes(';') && !header.includes(',') ? ';' : ',');
    }
    if (ext === '.jsonl' || ext === '.ndjson') return parseLines(text);
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Não consegui ler ${file}: ${err.message}`);
  }
}

/** A key that contains dots wins over walking: {"a.b": 1} answers "a.b". */
function getField(obj, field) {
  if (has(obj, field)) return obj[field];
  let cur = obj;
  for (const key of field.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (!has(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Walks `at`; each "*" opens an array or object, and the keys of opened objects become the row's `$key`. */
function walk(root, at) {
  let found = [{ keys: [], value: root }];
  for (const step of String(at || '').replace(/\[(\d+|\*)\]/g, '.$1').split('.').filter(Boolean)) {
    found = found.flatMap(({ keys, value }) => {
      if (step !== '*') return has(value, step) ? [{ keys, value: value[step] }] : [];
      if (Array.isArray(value)) return value.map((v) => ({ keys, value: v }));
      if (value === null || typeof value !== 'object') return [];
      return Object.entries(value).map(([k, v]) => ({ keys: [...keys, k], value: v }));
    });
  }
  return found;
}

function toRow({ keys, value }) {
  const row = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : { $value: value };
  return keys.length ? { $key: keys.join('.'), ...row } : row;
}

function toNumber(v) {
  if (typeof v === 'number') return v;
  return typeof v === 'string' && /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(v) ? Number(v) : NaN;
}

function compareValues(a, b) {
  const [x, y] = [toNumber(a), toNumber(b)];
  if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  return String(a).localeCompare(String(b));
}

export function parseCondition(text) {
  const m = String(text).match(/^\s*(.+?)\s*(>=|<=|!=|!~|=|>|<|~)\s*(.*?)\s*$/s);
  if (!m) throw new Error(`Condição inválida em \`where\`: "${text}" (use campo OPERADOR valor, com = != > >= < <= ~ !~).`);
  const [, field, op] = m;
  const want = m[3].replace(/^(["'])(.*)\1$/s, '$2');
  if (op === '~' || op === '!~') {
    const re = new RegExp(want, 'i');
    return (row) => {
      const v = getField(row, field);
      return re.test(typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')) === (op === '~');
    };
  }
  if (op === '=' || op === '!=') {
    return (row) => {
      const v = getField(row, field) ?? null;
      const same = typeof v === 'number' ? v === toNumber(want) : String(v) === want;
      return same === (op === '=');
    };
  }
  const limit = toNumber(want);
  if (Number.isNaN(limit)) throw new Error(`\`${op}\` em \`where\` compara números: "${text}".`);
  return (row) => {
    const v = toNumber(getField(row, field));
    return op === '>' ? v > limit : op === '>=' ? v >= limit : op === '<' ? v < limit : v <= limit;
  };
}

function groupRows(rows, fields, stats) {
  const groups = new Map();
  for (const row of rows) {
    const values = fields.map((f) => getField(row, f) ?? null);
    const id = JSON.stringify(values);
    if (!groups.has(id)) groups.set(id, { values, rows: [] });
    groups.get(id).rows.push(row);
  }
  return [...groups.values()]
    .map((g) => {
      const out = Object.fromEntries(fields.map((f, i) => [f, g.values[i]]));
      out.count = g.rows.length;
      for (const f of stats) {
        const nums = g.rows.map((r) => toNumber(getField(r, f))).filter((n) => !Number.isNaN(n));
        const sum = nums.reduce((a, b) => a + b, 0);
        out[`${f}.sum`] = nums.length ? sum : null;
        out[`${f}.avg`] = nums.length ? Number((sum / nums.length).toPrecision(6)) : null;
        out[`${f}.min`] = nums.length ? nums.reduce((a, b) => Math.min(a, b)) : null;
        out[`${f}.max`] = nums.length ? nums.reduce((a, b) => Math.max(a, b)) : null;
      }
      return out;
    })
    .sort((a, b) => b.count - a.count);
}

function clip(value) {
  if (value === undefined) return null;
  if (typeof value === 'string') return value.length > MAX_CELL_CHARS ? `${value.slice(0, MAX_CELL_CHARS)}…` : value;
  if (value === null || typeof value !== 'object' || JSON.stringify(value).length <= MAX_CELL_CHARS) return value;
  return Array.isArray(value) ? `[lista com ${value.length}]` : `{${Object.keys(value).slice(0, 12).join(', ')}}`;
}

/** Keys, types, sizes and one example: what `print(type(d), len(d), d.keys())` is written for. */
function describe(value, depth = 0) {
  if (Array.isArray(value)) {
    if (!value.length) return { type: 'array', length: 0 };
    return { type: 'array', length: value.length, first: depth < 3 ? describe(value[0], depth + 1) : clip(value[0]) };
  }
  if (value === null || typeof value !== 'object') return clip(value);
  const entries = Object.entries(value);
  const shown = entries.slice(0, depth === 0 ? 40 : 15);
  const keys = Object.fromEntries(shown.map(([k, v]) => [k, depth < 3 ? describe(v, depth + 1) : clip(v)]));
  return { type: 'object', size: entries.length, keys, ...(entries.length > shown.length ? { moreKeys: entries.length - shown.length } : {}) };
}

function listFiles(args) {
  const raw = [args.path, args.paths].flat().filter(Boolean).map(String);
  if (!raw.length) throw new Error('Informe `path` ou `paths` (caminho absoluto; aceita * e **).');
  const files = raw.flatMap((p) => {
    if (!path.isAbsolute(p)) throw new Error(`Caminho deve ser absoluto (recebido: "${p}").`);
    if (fs.existsSync(p) || !/[*?]/.test(p)) return [path.resolve(p)];
    return fs.globSync(p.replaceAll('\\', '/')).filter((f) => fs.statSync(f).isFile()).map((f) => path.resolve(f)).sort();
  });
  if (!files.length) throw new Error(`Nenhum arquivo encontrado em: ${raw.join(', ')}`);
  if (files.length > MAX_FILES) throw new Error(`${files.length} arquivos encontrados; o limite é ${MAX_FILES}. Use um padrão mais estreito.`);
  // Everything is in memory at once: past this, Node could run out and take the other tools down with it.
  const total = files.reduce((sum, f) => sum + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0);
  if (total > MAX_TOTAL_BYTES) throw new Error(`${files.length} arquivo(s) somam ${Math.round(total / 1048576)} MB; o limite é 256 MB. Use menos arquivos por chamada.`);
  return [...new Set(files)];
}

export function asList(value) {
  return value === undefined || value === null || value === '' ? [] : [value].flat().map(String);
}

export function dataQuery(args = {}) {
  const files = listFiles(args);
  const where = asList(args.where).map(parseCondition);
  const [select, groupBy, stats] = [asList(args.select), asList(args.groupBy), asList(args.stats)];
  if (stats.length && !groupBy.length) throw new Error('`stats` precisa de `groupBy`.');
  const wantsRows = where.length || select.length || groupBy.length || args.sort || args.limit;

  // Files usually share a long folder: show only what tells them apart.
  const common = files.length > 1 ? files.map((f) => path.dirname(f)).reduce((a, b) => {
    while (path.relative(a, b).startsWith('..')) a = path.dirname(a);
    return a;
  }) : path.dirname(files[0]);
  const label = (f) => path.relative(common, f) || f;

  const errors = [];
  const found = files.flatMap((file) => {
    try {
      return walk(loadData(file), args.at).map((hit) => ({ ...hit, file }));
    } catch (err) {
      if (files.length === 1) throw err;
      errors.push(err.message);
      return [];
    }
  });
  const base = { ...(files.length > 1 ? { folder: common, files: files.length } : {}), ...(errors.length ? { errors: errors.slice(0, 5), errorCount: errors.length } : {}) };
  if (!found.length) return { ...base, matched: 0, hint: `Nada em \`at\`: "${args.at || ''}". Chame só com \`path\` para ver a estrutura.` };

  if (!wantsRows) {
    const shown = found.slice(0, 5).map((hit) => ({
      ...(files.length > 1 ? { file: label(hit.file) } : {}),
      ...(hit.keys.length ? { key: hit.keys.join('.') } : {}),
      data: describe(hit.value),
    }));
    let out = { ...base, matched: found.length, shape: shown };
    while (JSON.stringify(out).length > MAX_OUTPUT_CHARS && out.shape.length > 1) out = { ...out, shape: out.shape.slice(0, -1) };
    const text = JSON.stringify(out);
    if (text.length <= MAX_OUTPUT_CHARS) return out;
    return { ...base, matched: found.length, truncated: true, keys: Object.keys(found[0].value).slice(0, 100), hint: 'Estrutura grande: use `at` para entrar em uma chave.' };
  }

  let rows = found.flatMap((hit) => {
    const items = Array.isArray(hit.value) ? hit.value.map((value) => ({ keys: hit.keys, value })) : [hit];
    return items.map((item) => (files.length > 1 ? { $file: label(hit.file), ...toRow(item) } : toRow(item)));
  });
  const total = rows.length;
  rows = rows.filter((row) => where.every((test) => test(row)));
  const matched = rows.length;
  if (groupBy.length) rows = groupRows(rows, groupBy, stats);
  if (args.sort) {
    const desc = String(args.sort).startsWith('-');
    const field = String(args.sort).slice(desc ? 1 : 0);
    const key = (row) => getField(row, field) ?? null;
    // Rows without the field go last in both directions.
    rows = rows.toSorted((a, b) => (key(a) === null) - (key(b) === null) || compareValues(key(a), key(b)) * (desc ? -1 : 1));
  }

  const limit = Math.max(1, Math.min(200, Math.trunc(Number(args.limit)) || 20));
  const page = rows.slice(0, limit);
  const auto = [...new Set(page.flatMap((row) => Object.keys(row)))];
  const columns = select.length && !groupBy.length ? [...(files.length > 1 && !select.includes('$file') ? ['$file'] : []), ...select] : auto.slice(0, MAX_AUTO_COLUMNS);
  const moreColumns = select.length ? 0 : auto.length - columns.length;
  const out = [];
  let chars = 0;
  for (const row of page) {
    const cells = columns.map((c) => clip(getField(row, c)));
    chars += JSON.stringify(cells).length;
    if (chars > MAX_OUTPUT_CHARS && out.length) break;
    out.push(cells);
  }
  return {
    ...base,
    total,
    matched,
    ...(groupBy.length ? { groups: rows.length } : {}),
    columns,
    ...(moreColumns > 0 ? { moreColumns, hint: 'Escolha campos com `select`, ou abra o objeto em linhas com `at: "*"`.' } : {}),
    rows: out,
    ...(out.length < rows.length ? { truncated: true } : {}),
  };
}
