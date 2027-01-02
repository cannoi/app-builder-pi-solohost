/**
 * Read-only application data & seed-drift inspector.
 *
 * Inspects a generated/imported project's live SQLite databases (`data/*.db`,
 * `*.sqlite`) and `data/*.json` files strictly read-only, and detects the
 * common `if (count === 0)` seed trap where newly added sample rows are
 * silently skipped because a database already exists with fewer rows.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { looksLikeSecret } from '../utils/mask.js';

const SENSITIVE_COL_RE = /(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key|hash|salt|session|cookie|ssn|credit|card[_-]?num|cvv|otp|pin)/i;
const SENSITIVE_FILE_RE = /(?:secret|credential|\.env|keystore|token|private)/i;
const SKIP_JSON_FILES = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'jsconfig.json', 'blueprint.json']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.builder-sandboxes', 'dist', 'build', '.next', 'coverage']);

const SQLITE_EXT_RE = /\.(?:db|sqlite|sqlite3)$/i;
const MAX_SQLITE_BYTES = 50 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

const SERVER_CANDIDATES = [
  'src/server.js', 'server.js', 'src/server.mjs', 'server.mjs', 'src/server.cjs', 'server.cjs',
  'src/db.js', 'db.js', 'src/db.mjs', 'db.mjs', 'src/database.js', 'database.js',
  'src/seed.js', 'seed.js', 'src/index.js', 'index.js', 'src/app.js', 'app.js',
];

const ZERO_COUNT_COND_RE = /(?:(?:\bcount\b|\bcnt\b|\btotal\b|\blength\b|\bnum\b|\bsize\b|\bexisting\b)\s*(?:===?\s*0|<\s*1)|!\s*\(?\s*(?:[A-Za-z_$][\w$]*\.)?(?:count|cnt|total|existing|rows\.length|hasSeed\w*)\b)/i;

export const DATA_OR_SEED_REQUEST_RE = /(?:^|[\s,.;:!?])(?:seed|sample\s+(?:data|items?|products?|menu|records?|rows?)|add\s+(?:more\s+|popular\s+|sample\s+)?(?:items?|products?|drinks?|menu|dishes?|foods?|records?|entries|posts?|tasks?|categories|data)|populate|insert|missing\s+(?:items?|products?|menu|list|data)|not\s+showing|doesn['’]t\s+show|don['’]t\s+see|empty\s+(?:list|menu|catalog)|thêm\s+(?:các\s+|một\s+số\s+|vài\s+|nhiều\s+)?(?:món|sản\s+phẩm|đồ\s+uống|trà|mục|danh\s+sách|dữ\s+liệu|bài|bản\s+ghi)|bổ\s+sung\s+(?:các\s+)?(?:món|sản\s+phẩm|dữ\s+liệu|menu)|dữ\s+liệu\s+mẫu|sản\s+phẩm\s+mẫu|không\s+thấy\s+(?:được\s+)?(?:danh\s+sách|sản\s+phẩm|món|menu|dữ\s+liệu)|chưa\s+thấy\s+(?:danh\s+sách|sản\s+phẩm|món|menu|dữ\s+liệu)|không\s+hiển\s+thị|không\s+hiện|trống|thực\s+đơn|menu)(?=$|[\s,.;:!?])/iu;

export const IMAGE_ASSET_REQUEST_RE = /(?:^|[\s,.;:!?])(?:images?|photos?|pictures?|thumbnails?|illustrations?|artworks?|avatars?|banners?|covers?|hình\s+ảnh|ảnh(?:\s+minh\s+họa|\s+sản\s+phẩm|\s+món|\s+đại\s+diện)?|kèm\s+(?:hình\s+)?ảnh|có\s+(?:hình\s+)?ảnh|hình\s+minh\s+họa)(?=$|[\s,.;:!?])/iu;

export function isDataOrSeedRequest(text = '') {
  return DATA_OR_SEED_REQUEST_RE.test(String(text || ''));
}

const IMAGE_ACTION_ONLY_RE = /(?:^|[\s,.;:!?])(?:upload(?:ing|ed|s)?|multipart|formdata|busboy|multer|file\s+input|tải\s+(?:\S+\s+){0,2}lên|up\s+ảnh|đăng\s+ảnh|chọn\s+ảnh|gửi\s+ảnh|xóa\s+ảnh|xoá\s+ảnh|delete\s+(?:a\s+|the\s+)?(?:photo|image|picture)s?|import\s+(?:a\s+|the\s+)?(?:photo|image|picture)s?|export\s+(?:a\s+|the\s+)?(?:photo|image|picture)s?|resize|crop|compress)(?=$|[\s,.;:!?])/iu;
const EXPLICIT_STATIC_ASSET_RE = /(?:^|[\s,.;:!?])(?:thumbnails?|illustrations?|artworks?|avatars?|banners?|covers?|svg|logo|icons?|minh\s+họa|ảnh\s+(?:mẫu|minh\s+họa|sản\s+phẩm|món|đại\s+diện|bìa)|kèm\s+(?:hình\s+)?ảnh|thêm\s+(?:hình\s+)?ảnh|bổ\s+sung\s+(?:hình\s+)?ảnh|add\s+(?:sample\s+|stock\s+|real\s+)?(?:images?|photos?|pictures?))(?=$|[\s,.;:!?])/iu;

export function isImageAssetRequest(text = '') {
  const s = String(text || '');
  if (!IMAGE_ASSET_REQUEST_RE.test(s)) return false;
  if (IMAGE_ACTION_ONLY_RE.test(s) && !EXPLICIT_STATIC_ASSET_RE.test(s)) return false;
  return true;
}

function sanitizeCell(colName, value) {
  if (value === null || value === undefined) return null;
  if (SENSITIVE_COL_RE.test(String(colName || ''))) return '[REDACTED]';
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    return `<blob ${value.byteLength} bytes>`;
  }
  const str = String(value);
  if (looksLikeSecret(str)) return '[REDACTED]';
  return str.length > 160 ? `${str.slice(0, 157)}...` : str;
}

function sanitizeRow(row) {
  if (!row || typeof row !== 'object') return sanitizeCell('', row);
  const out = {};
  const entries = Object.entries(row).slice(0, 20);
  for (const [k, v] of entries) {
    out[k] = sanitizeCell(k, v);
  }
  return out;
}

async function safeContainedRealPath(realRoot, candidate) {
  const lstat = await fs.lstat(candidate).catch(() => null);
  if (!lstat) return null;
  const resolved = lstat.isSymbolicLink()
    ? await fs.realpath(candidate).catch(() => null)
    : path.resolve(candidate);
  if (!resolved) return null;
  if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) return null;
  const stat = lstat.isSymbolicLink() ? await fs.stat(resolved).catch(() => null) : lstat;
  if (!stat) return null;
  return { full: resolved, stat };
}

async function discoverDataFiles(sourceDir, maxFiles = 8) {
  const realRoot = await fs.realpath(sourceDir).catch(() => path.resolve(sourceDir));
  const sqliteFiles = [];
  const jsonFiles = [];

  const scanDir = async (relDir, depth, allowJson) => {
    if (depth > 2) return;
    if (sqliteFiles.length + jsonFiles.length >= maxFiles * 2) return;
    const absDir = relDir ? path.join(realRoot, relDir) : realRoot;
    const safeDir = await safeContainedRealPath(realRoot, absDir);
    if (!safeDir || !safeDir.stat.isDirectory()) return;
    const entries = await fs.readdir(safeDir.full, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (sqliteFiles.length + jsonFiles.length >= maxFiles * 2) break;
      const name = ent.name;
      if (!name || name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      if (SENSITIVE_FILE_RE.test(name)) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      const abs = path.join(safeDir.full, name);
      if (ent.isDirectory() || ent.isSymbolicLink()) {
        const checked = await safeContainedRealPath(realRoot, abs);
        if (!checked) continue;
        if (checked.stat.isDirectory()) {
          // Only recurse into data/db-like directories or subdirectories already inside data/
          if (relDir || /^(?:data|db|database|storage|sqlite)$/i.test(name)) {
            await scanDir(rel, depth + 1, /^(?:data|db|database|storage)/i.test(rel));
          }
          continue;
        }
        if (checked.stat.isFile()) {
          if (SQLITE_EXT_RE.test(name) && sqliteFiles.length < maxFiles) {
            sqliteFiles.push({ rel, full: checked.full, size: checked.stat.size });
          } else if (allowJson && /\.json$/i.test(name) && !SKIP_JSON_FILES.has(name.toLowerCase()) && jsonFiles.length < maxFiles) {
            jsonFiles.push({ rel, full: checked.full, size: checked.stat.size });
          }
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat) continue;
      if (SQLITE_EXT_RE.test(name) && sqliteFiles.length < maxFiles) {
        sqliteFiles.push({ rel, full: abs, size: stat.size });
      } else if (allowJson && /\.json$/i.test(name) && !SKIP_JSON_FILES.has(name.toLowerCase()) && jsonFiles.length < maxFiles) {
        jsonFiles.push({ rel, full: abs, size: stat.size });
      }
    }
  };

  await scanDir('', 0, false);
  return { realRoot, sqliteFiles, jsonFiles };
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function readSqliteFile(fileInfo, { sampleLimit = 5, maxTables = 16 } = {}) {
  if (fileInfo.size > MAX_SQLITE_BYTES) {
    return { file: fileInfo.rel, sizeBytes: fileInfo.size, skipped: 'exceeds_50mb_limit', tables: [] };
  }
  if (fileInfo.size === 0) {
    return { file: fileInfo.rel, sizeBytes: 0, tables: [], note: 'empty_file' };
  }
  let db = null;
  try {
    db = new DatabaseSync(fileInfo.full, { readOnly: true });
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    const tables = [];
    for (const row of tableRows.slice(0, maxTables)) {
      const tName = String(row.name || '');
      if (!tName) continue;
      const q = quoteIdent(tName);
      const cols = db.prepare(`PRAGMA table_info(${q})`).all().map((c) => String(c.name || '')).filter(Boolean);
      const cntRow = db.prepare(`SELECT COUNT(*) AS count FROM ${q}`).get();
      const rowCount = Number(cntRow?.count ?? 0);
      const sampleRaw = sampleLimit > 0
        ? db.prepare(`SELECT * FROM ${q} LIMIT ?`).all(sampleLimit)
        : [];
      tables.push({
        name: tName,
        rowCount,
        columns: cols,
        sampleRows: sampleRaw.map(sanitizeRow),
      });
    }
    return {
      file: fileInfo.rel,
      sizeBytes: fileInfo.size,
      tableCount: tableRows.length,
      truncatedTables: tableRows.length > maxTables,
      tables,
    };
  } catch (err) {
    return {
      file: fileInfo.rel,
      sizeBytes: fileInfo.size,
      error: String(err?.message || err).slice(0, 200),
      tables: [],
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

async function readJsonStoreFile(fileInfo, { sampleLimit = 5 } = {}) {
  if (fileInfo.size > MAX_JSON_BYTES) {
    return { file: fileInfo.rel, sizeBytes: fileInfo.size, skipped: 'exceeds_2mb_limit' };
  }
  try {
    const raw = await fs.readFile(fileInfo.full, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return {
        file: fileInfo.rel,
        sizeBytes: fileInfo.size,
        kind: 'array',
        rowCount: parsed.length,
        sampleRows: parsed.slice(0, sampleLimit).map(sanitizeRow),
      };
    }
    if (parsed && typeof parsed === 'object') {
      const keys = Object.keys(parsed);
      const collections = {};
      for (const k of keys.slice(0, 16)) {
        if (Array.isArray(parsed[k])) {
          collections[k] = parsed[k].length;
        }
      }
      return {
        file: fileInfo.rel,
        sizeBytes: fileInfo.size,
        kind: 'object',
        keys: keys.slice(0, 20),
        collections,
      };
    }
    return { file: fileInfo.rel, sizeBytes: fileInfo.size, kind: typeof parsed };
  } catch (err) {
    return { file: fileInfo.rel, sizeBytes: fileInfo.size, error: String(err?.message || err).slice(0, 200) };
  }
}

/**
 * Inspect SQLite databases and data/*.json files inside `sourceDir` strictly read-only.
 */
export async function inspectAppDatabase(sourceDir, { sampleLimit = 5, maxTables = 16, maxFiles = 6 } = {}) {
  if (!sourceDir) {
    return { ok: false, error: 'Missing sourceDir', databases: [], jsonStores: [], tableCounts: {}, summary: 'No source directory.' };
  }
  const lim = Math.max(0, Math.min(20, Number(sampleLimit) || 5));
  const { sqliteFiles, jsonFiles } = await discoverDataFiles(sourceDir, maxFiles);

  const databases = sqliteFiles.map((f) => readSqliteFile(f, { sampleLimit: lim, maxTables }));
  const jsonStores = await Promise.all(jsonFiles.map((f) => readJsonStoreFile(f, { sampleLimit: lim })));

  const tableCounts = Object.create(null);
  const summaryParts = [];
  for (const db of databases) {
    if (db.error) {
      summaryParts.push(`${db.file}: error(${db.error})`);
      continue;
    }
    const parts = (db.tables || []).map((t) => {
      const prev = tableCounts[t.name];
      if (prev === undefined || t.rowCount > prev) tableCounts[t.name] = t.rowCount;
      return `${t.name}=${t.rowCount}`;
    });
    summaryParts.push(`${db.file}[${parts.join(', ') || 'no tables'}]`);
  }
  for (const js of jsonStores) {
    if (js.kind === 'array') summaryParts.push(`${js.file}[${js.rowCount} items]`);
    else if (js.kind === 'object' && js.collections && Object.keys(js.collections).length) {
      const cp = Object.entries(js.collections).map(([k, v]) => `${k}=${v}`).join(', ');
      summaryParts.push(`${js.file}{${cp}}`);
    }
  }

  return {
    ok: true,
    databases,
    jsonStores,
    tableCounts: { ...tableCounts },
    summary: summaryParts.length ? summaryParts.join('; ') : 'No SQLite DB or data/*.json files found in project source.',
  };
}

/**
 * Strip JS string contents and comments while keeping character offsets aligned
 * (replacing removed bytes with spaces) so brace/bracket scanning stays exact.
 */
function maskJsStringsAndComments(code) {
  const n = code.length;
  const out = new Array(n);
  let i = 0;
  let state = 'code'; // code | single | double | template | line | block
  while (i < n) {
    const ch = code[i];
    const next = i + 1 < n ? code[i + 1] : '';
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        state = 'line';
        continue;
      }
      if (ch === '/' && next === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        state = 'block';
        continue;
      }
      if (ch === "'") { out[i] = "'"; i += 1; state = 'single'; continue; }
      if (ch === '"') { out[i] = '"'; i += 1; state = 'double'; continue; }
      if (ch === '`') { out[i] = '`'; i += 1; state = 'template'; continue; }
      out[i] = ch;
      i += 1;
    } else if (state === 'line') {
      if (ch === '\n') { out[i] = '\n'; state = 'code'; }
      else out[i] = ' ';
      i += 1;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        state = 'code';
        continue;
      }
      out[i] = ch === '\n' ? '\n' : ' ';
      i += 1;
    } else {
      const quote = state === 'single' ? "'" : (state === 'double' ? '"' : '`');
      if (ch === '\\' && i + 1 < n) {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
        continue;
      }
      if (ch === quote) {
        out[i] = quote;
        i += 1;
        state = 'code';
        continue;
      }
      out[i] = ch === '\n' ? '\n' : ' ';
      i += 1;
    }
  }
  return out.join('');
}

function findMatchingDelim(masked, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function countTopLevelArrayElements(maskedSlice) {
  // maskedSlice begins right after '[' and ends right before ']'
  let depthBrace = 0;
  let depthBrack = 0;
  let depthParen = 0;
  let count = 0;
  let hasToken = false;
  for (let i = 0; i < maskedSlice.length; i += 1) {
    const ch = maskedSlice[i];
    if (ch === '{') { depthBrace += 1; hasToken = true; }
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === '[') { depthBrack += 1; hasToken = true; }
    else if (ch === ']') depthBrack = Math.max(0, depthBrack - 1);
    else if (ch === '(') { depthParen += 1; hasToken = true; }
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === ',' && depthBrace === 0 && depthBrack === 0 && depthParen === 0) {
      if (hasToken) count += 1;
      hasToken = false;
    } else if (!/\s/.test(ch) && depthBrace === 0 && depthBrack === 0 && depthParen === 0) {
      hasToken = true;
    }
  }
  if (hasToken) count += 1;
  return count;
}

function indexNamedArrayLiterals(code, masked) {
  const map = new Map();
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[/g;
  let m;
  while ((m = declRe.exec(masked)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelim(masked, openIdx, '[', ']');
    if (closeIdx === -1) continue;
    const inner = masked.slice(openIdx + 1, closeIdx);
    const len = countTopLevelArrayElements(inner);
    if (len > 0) {
      map.set(m[1], { count: len, start: m.index, end: closeIdx + 1 });
    }
  }
  return map;
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function estimateSeedCountInBlock(blockMasked, allArrays) {
  let best = 0;
  // 1. Named arrays declared inside this block
  const localDeclRe = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*\[/g;
  let m;
  while ((m = localDeclRe.exec(blockMasked)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelim(blockMasked, openIdx, '[', ']');
    if (closeIdx === -1) continue;
    const inner = blockMasked.slice(openIdx + 1, closeIdx);
    // Prefer arrays of objects/tuples/strings, ignore tiny metadata arrays like ['a']
    if (inner.includes('{') || inner.includes('[') || inner.includes("'") || inner.includes('"')) {
      const c = countTopLevelArrayElements(inner);
      if (c > best) best = c;
    }
  }
  // 2. Inline `for (... of [...])` or `[...].forEach(`
  const inlineOfRe = /\bof\s*\[/g;
  while ((m = inlineOfRe.exec(blockMasked)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingDelim(blockMasked, openIdx, '[', ']');
    if (closeIdx === -1) continue;
    const c = countTopLevelArrayElements(blockMasked.slice(openIdx + 1, closeIdx));
    if (c > best) best = c;
  }
  // 3. Hoisted array variable iterated inside the block
  const refRe = /(?:\bof\s+([A-Za-z_$][\w$]*)\b|\b([A-Za-z_$][\w$]*)\.forEach\s*\()/g;
  while ((m = refRe.exec(blockMasked)) !== null) {
    const varName = m[1] || m[2];
    const info = allArrays.get(varName);
    if (info && info.count > best) best = info.count;
  }
  // 4. Direct repeated `.run(...)` calls when no loop exists in the block
  if (best === 0 && !/\b(?:for|while)\s*\(|\.forEach\s*\(|\.map\s*\(/.test(blockMasked)) {
    const runCalls = blockMasked.match(/\.run\s*\(/g) || [];
    if (runCalls.length > 0) best = runCalls.length;
  }
  return best;
}

function lookupTableCount(tableCounts, tableName) {
  if (!tableCounts || !tableName) return null;
  if (Object.prototype.hasOwnProperty.call(tableCounts, tableName)) return Number(tableCounts[tableName]);
  const lower = String(tableName).toLowerCase();
  for (const [k, v] of Object.entries(tableCounts)) {
    if (String(k).toLowerCase() === lower) return Number(v);
  }
  return null;
}

/**
 * Scan candidate server/DB files for `if (count === 0)` seed blocks and compare
 * against live SQLite row counts to detect unapplied seed items.
 */
export async function detectSeedDrift(sourceDir, { dbInspection = null } = {}) {
  const inspection = dbInspection || await inspectAppDatabase(sourceDir, { sampleLimit: 2 });
  const tableCounts = inspection?.tableCounts || {};
  const guardedSeeds = [];
  const hardcodesDataDirFiles = [];

  for (const rel of SERVER_CANDIDATES) {
    const full = path.join(sourceDir, rel);
    const code = await fs.readFile(full, 'utf8').catch(() => null);
    if (!code) continue;

    if (/(?:path\.join|path\.resolve)\s*\([^;\n]{0,160}['"`]data['"`]/.test(code) && !/env\.DATA_DIR/.test(code)) {
      hardcodesDataDirFiles.push(rel);
    }

    const masked = maskJsStringsAndComments(code);
    const allArrays = indexNamedArrayLiterals(code, masked);

    const ifRe = /\bif\s*\(/g;
    let m;
    while ((m = ifRe.exec(masked)) !== null) {
      const parenOpen = m.index + m[0].length - 1;
      const parenClose = findMatchingDelim(masked, parenOpen, '(', ')');
      if (parenClose === -1 || parenClose - parenOpen > 220) continue;
      const condRaw = code.slice(parenOpen + 1, parenClose).trim();
      if (!ZERO_COUNT_COND_RE.test(condRaw)) continue;

      // Expect `{` right after `)` (skipping whitespace)
      let braceOpen = parenClose + 1;
      while (braceOpen < masked.length && /\s/.test(masked[braceOpen])) braceOpen += 1;
      if (masked[braceOpen] !== '{') continue;
      const braceClose = findMatchingDelim(masked, braceOpen, '{', '}');
      if (braceClose === -1) continue;

      const blockRaw = code.slice(braceOpen + 1, braceClose);
      const blockMasked = masked.slice(braceOpen + 1, braceClose);

      const insertMatch = blockRaw.match(/INSERT(?:\s+OR\s+\w+)?\s+INTO\s+[`"\[]?([A-Za-z_][A-Za-z0-9_]*)[`"\]]?/i);
      if (!insertMatch) continue;
      const table = insertMatch[1];
      const seedCount = estimateSeedCountInBlock(blockMasked, allArrays);
      if (seedCount <= 0) continue;

      const dbCount = lookupTableCount(tableCounts, table);
      guardedSeeds.push({
        file: rel,
        line: lineNumberAt(code, m.index),
        table,
        condition: condRaw.slice(0, 120),
        seedCount,
        dbCount,
        guardedOnNonEmptyDb: dbCount !== null && dbCount > 0,
        drift: dbCount !== null && dbCount > 0 && seedCount > dbCount,
      });
    }
  }

  const drifted = guardedSeeds.filter((s) => s.drift);
  const warnings = drifted.map(
    (s) => `${s.file}:${s.line} seeds ${s.seedCount} rows into "${s.table}" inside if (${s.condition}), but the live DB already has ${s.dbCount} row(s), so ${s.seedCount - s.dbCount} new seed row(s) are skipped on startup.`,
  );

  return {
    hasDrift: drifted.length > 0,
    drifted,
    guardedSeeds,
    hardcodesDataDirFiles,
    tableCounts,
    warnings,
  };
}

export function formatSeedRealityHint(driftReport, inspection) {
  if (!driftReport && !inspection) return '';
  const lines = [];
  const summary = inspection?.summary || '';
  if (summary && !summary.startsWith('No SQLite DB')) {
    lines.push(`LIVE DATABASE STATE: ${summary}`);
    for (const db of (inspection?.databases || [])) {
      for (const t of (db.tables || []).slice(0, 6)) {
        if (t.sampleRows?.length) {
          const names = t.sampleRows
            .map((r) => r.name || r.title || r.label || r.author || r.id)
            .filter((v) => v !== undefined && v !== null)
            .slice(0, 4);
          if (names.length) {
            lines.push(`  - ${db.file} -> table "${t.name}" (${t.rowCount} rows), sample: ${JSON.stringify(names)}`);
          }
        }
      }
    }
  }
  const nonEmptyGuarded = (driftReport?.guardedSeeds || []).filter((s) => s.guardedOnNonEmptyDb);
  if (driftReport?.warnings?.length) {
    lines.push('SEED DRIFT DETECTED (CRITICAL):');
    for (const w of driftReport.warnings) lines.push(`  - ${w}`);
  }
  if (nonEmptyGuarded.length || driftReport?.hasDrift) {
    lines.push(
      'RULE FOR SEEDING EXISTING DATABASES:',
      '- Do NOT only append items inside `if (count === 0)` — the existing database already has rows, so that block will be skipped!',
      '- Use idempotent per-item seeding (e.g. check `SELECT id FROM table WHERE name = ?` before `INSERT`, or `INSERT OR IGNORE`, and `UPDATE` image/description when upgrading existing rows) so BOTH existing and brand-new databases contain all requested items.',
      '- Keep existing category filter chips/tabs synchronized with any new categories introduced by added items.',
    );
  }
  if (driftReport?.hardcodesDataDirFiles?.length) {
    lines.push(`- Note: ${driftReport.hardcodesDataDirFiles.join(', ')} hardcodes the data/ directory instead of \`process.env.DATA_DIR || path.join(process.cwd(), 'data')\`. Prefer supporting \`process.env.DATA_DIR\` when editing the server file.`);
  }
  return lines.length ? `DATABASE SEED REALITY HINT:\n${lines.join('\n')}` : '';
}

export function formatImageAssetHint() {
  return [
    'MEDIA / IMAGE ASSET HINT (CRITICAL):',
    '- The user explicitly requested real images/photos (not emoji-only placeholders).',
    '- Do NOT use raw emoji (e.g. 🧋, 🍵) as the only image or unverified external internet URLs that may break offline or hit CORS/404.',
    '- Create crisp, distinct local SVG image files under `public/images/<slug>.svg` (or valid local PNG/WebP assets) matching each item, store their relative path (e.g. `/images/<slug>.svg` or `images/<slug>.svg`) in the item data/DB, and render them with `<img>` elements (with meaningful `alt` text and fixed clean aspect ratio; fall back to emoji only when a value is not a path/URL/data-URI).',
    '- Verify the server static file handler serves `.svg` with `Content-Type: image/svg+xml` (and `.webp` with `image/webp`) instead of falling back to `index.html`.',
  ].join('\n');
}

export const MULTILANG_REQUEST_RE = /(?<![\p{L}\p{N}_])(đa\s*ngôn\s*ngữ|multi[-\s]*lang(?:uage)?|i18n|nút\s*(?:chọn|đổi|chuyển)\s*(?:\d+\s*)?ngôn\s*ngữ|language\s*(?:switcher|selector|toggle|dropdown)|chuyển\s*(?:đổi\s*)?(?:\d+\s*)?ngôn\s*ngữ|hỗ\s*trợ\s*(?:\d+\s*)?ngôn\s*ngữ|(?:\d+|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)\s*(?:ngôn\s*ngữ|languages?)|dịch\s*giao\s*diện|switch\s*language)(?![\p{L}\p{N}_])/iu;

export function isMultiLangRequest(text = '') {
  return MULTILANG_REQUEST_RE.test(String(text || ''));
}

export async function checkMultiLangAntiStub({ sourceDir, cleanRequest = '', approvedPlanText = '' } = {}) {
  const combined = `${cleanRequest || ''}\n${approvedPlanText || ''}`.trim();
  if (!sourceDir || !isMultiLangRequest(combined)) return [];

  const issues = [];
  const candidates = [];
  for (const dirRel of ['public', '.']) {
    const dirAbs = dirRel === '.' ? sourceDir : path.join(sourceDir, dirRel);
    try {
      const entries = await fs.readdir(dirAbs, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (/\.(?:html?|js|mjs)$/i.test(e.name) && !/vendor/i.test(e.name)) {
          const content = await fs.readFile(path.join(dirAbs, e.name), 'utf8').catch(() => '');
          if (content) candidates.push({ rel: dirRel === '.' ? e.name : `${dirRel}/${e.name}`, content });
        }
      }
    } catch { /* ignore */ }
  }

  const htmlText = candidates.filter((f) => /\.html?$/i.test(f.rel)).map((f) => f.content).join('\n');
  const jsText = candidates.filter((f) => /\.(?:js|mjs)$/i.test(f.rel)).map((f) => f.content).join('\n');
  const allText = `${htmlText}\n${jsText}`;

  // 1. Detect explicit stub/mock banners instead of real i18n dictionary translation
  const stubHit = jsText.match(/(?:đã\s*được\s*thêm\s*\(\s*(?:dịch\s*máy|tự\s*động|demo|mock)[^'"`\n]{0,60}|placeholder\s*translation|translation\s*coming\s*soon|not\s*translated\s*yet)/i);
  if (stubHit) {
    issues.push({
      code: 'MULTILANG_STUB_DETECTED',
      layer: 'browser',
      criterionId: 'i18n_switcher_works',
      message: `[MULTILANG_STUB_DETECTED] Found fake translation stub text "${stubHit[0]}" instead of real DOM dictionary switching.`,
    });
  }

  // 2. Detect dead/unused locale constants (`EXPANDED_LOCALES` declared with >=3 items while active `T`/`LOCALES` map only has <=2)
  const dictMatch = jsText.match(/(?:const|let|var)\s+(?:LOCALES|T|TRANSLATIONS|MESSAGES|I18N)\s*=\s*\{([\s\S]{1,16000}?)\n\};/);
  let dictLangCount = 0;
  if (dictMatch?.[1]) {
    const keys = [...dictMatch[1].matchAll(/(?:^|\n)\s*['"]?([a-z]{2}(?:-[A-Z]{2})?)['"]?\s*:\s*\{/g)].map((m) => m[1]);
    dictLangCount = new Set(keys).size;
  }
  const hasDynamicTranslateAll = /EXPANDED_LOCALES/.test(jsText) && dictLangCount > 0 && dictLangCount <= 2;
  const reqCountMatch = combined.match(/\b([3-9]|1[0-4])\s*(?:ngôn ngữ|languages?)\b/i);
  const requestedCount = reqCountMatch ? Number(reqCountMatch[1]) : 0;

  if (hasDynamicTranslateAll && !/translatePage|applyTranslations/i.test(jsText)) {
    issues.push({
      code: 'MULTILANG_UNUSED_LOCALE_LIST',
      layer: 'browser',
      criterionId: 'i18n_switcher_works',
      message: `[MULTILANG_UNUSED_LOCALE_LIST] Locale list declared (EXPANDED_LOCALES) without wiring real dictionary entries beyond ${dictLangCount} language(s).`,
    });
  } else if (requestedCount >= 3 && dictLangCount > 0 && dictLangCount < Math.min(requestedCount, 3)) {
    issues.push({
      code: 'MULTILANG_INSUFFICIENT_LOCALES',
      layer: 'browser',
      criterionId: 'i18n_switcher_works',
      message: `[MULTILANG_INSUFFICIENT_LOCALES] User requested ${requestedCount} languages, but translation dictionary only defines ${dictLangCount} locale(s). Implement real translations for the requested languages.`,
    });
  }

  // 3. Verify language control exists in HTML or is dynamically mounted by JS
  const hasLangControl = /id\s*=\s*["'][^"']*(?:lang|locale)[^"']*["']/i.test(allText)
    || /data-lang\b/i.test(allText);
  if (!hasLangControl) {
    issues.push({
      code: 'MULTILANG_CONTROL_MISSING',
      layer: 'browser',
      criterionId: 'i18n_switcher_works',
      message: '[MULTILANG_CONTROL_MISSING] Multi-language switcher requested, but no language selector element (#lang-switcher / data-lang) was found in HTML/JS.',
    });
  }

  return issues;
}

export async function evaluatePostEditGrounding({
  sourceDir,
  cleanRequest = '',
  approvedPlanText = '',
  touchedPaths = [],
  baselineSeedDrift = null,
  runtime = null,
  isIntermediateMissionStep = false,
} = {}) {
  const failures = [];
  const paths = Array.isArray(touchedPaths) ? touchedPaths.map((p) => String(p || '')).filter(Boolean) : [];
  if (isIntermediateMissionStep || paths.length === 0 || runtime?.status === 'failed') {
    return failures;
  }

  if (isDataOrSeedRequest(cleanRequest) && sourceDir && paths.some((p) => !/(?:^|\/)(?:public|static|client|frontend|assets|views|dist|build)\//i.test(p) && /(?:^|\/)(?:server|app|index|db|database|seed)\.(?:m?js|cjs)$/i.test(p))) {
    try {
      const afterDrift = await detectSeedDrift(sourceDir);
      if (afterDrift.hasDrift) {
        const baseByTable = new Map((baselineSeedDrift?.guardedSeeds || []).map((s) => [String(s.table || '').toLowerCase(), s]));
        const blocking = afterDrift.drifted.filter((d) => {
          const prev = baseByTable.get(String(d.table || '').toLowerCase());
          if (!prev) return true;
          return d.seedCount > prev.seedCount || (prev.dbCount !== null && d.dbCount <= prev.dbCount);
        });
        if (blocking.length) {
          const detail = blocking
            .map((d) => `${d.file}:${d.line} table "${d.table}" seeds ${d.seedCount} inside if(${d.condition}) but live DB still has ${d.dbCount} row(s)`)
            .join('; ');
          failures.push({
            code: 'SEED_DRIFT_NOT_APPLIED',
            layer: 'backend',
            criterionId: 'data_persistence',
            message: `[SEED_DRIFT_NOT_APPLIED] ${detail}. Replace or supplement the if(count===0) block with idempotent per-item INSERT (check SELECT by unique name/slug or INSERT OR IGNORE, and UPDATE image/description for existing rows) so the existing database receives the new rows on startup.`,
            drifted: blocking,
          });
        }
      }
    } catch { /* non-fatal */ }
  }

  if (isImageAssetRequest(cleanRequest)) {
    const m = runtime?.e2e?.evidence?.initialMetrics || runtime?.e2e?.evidence?.afterMetrics || null;
    const browserChecked = Boolean(m && runtime?.e2e?.skipped !== true && runtime?.e2e?.evidence?.browserAvailable !== false);
    if (browserChecked && typeof m.imgTagCount === 'number') {
      if (m.imgTagCount === 0) {
        failures.push({
          code: 'MISSING_OR_BROKEN_IMAGES',
          layer: 'browser',
          criterionId: 'ui_media',
          message: '[MISSING_OR_BROKEN_IMAGES] The user explicitly requested images/photos, but the rendered page has 0 visible <img> elements (excluding the Builder badge). Create crisp local SVG files under public/images/<slug>.svg (and update existing DB rows), serve .svg as image/svg+xml, and render them with <img> tags instead of emoji-only placeholders.',
        });
      } else if (Number(m.brokenImageCount || 0) > 0) {
        failures.push({
          code: 'MISSING_OR_BROKEN_IMAGES',
          layer: 'browser',
          criterionId: 'ui_media',
          message: `[MISSING_OR_BROKEN_IMAGES] ${m.brokenImageCount} visible <img> element(s) failed to load (naturalWidth === 0). Ensure every image path exists under public/images/ and that the server static handler serves .svg with Content-Type: image/svg+xml (and .png/.jpg/.webp properly) without falling back to index.html.`,
        });
      }
    }
  }

  const i18nIssues = await checkMultiLangAntiStub({ sourceDir, cleanRequest, approvedPlanText }).catch(() => []);
  if (i18nIssues.length) failures.push(...i18nIssues);

  return failures;
}

export default {
  DATA_OR_SEED_REQUEST_RE,
  IMAGE_ASSET_REQUEST_RE,
  MULTILANG_REQUEST_RE,
  isDataOrSeedRequest,
  isImageAssetRequest,
  isMultiLangRequest,
  inspectAppDatabase,
  detectSeedDrift,
  formatSeedRealityHint,
  formatImageAssetHint,
  checkMultiLangAntiStub,
  evaluatePostEditGrounding,
};
