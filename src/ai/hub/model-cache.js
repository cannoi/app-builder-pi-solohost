/**
 * Versioned Model Catalog Cache (v1.60).
 * Keeps bulky provider model arrays (e.g. 340+ OpenRouter models = ~300 KB each)
 * out of SQLite `settings.aiHub` while remaining 100% transparent to Hub callers.
 * Features: schema version, TTL, mtime-aware in-memory cache, atomic writes,
 * invalidation, offline stale fallback, and automatic one-way migration.
 */
import fs from 'node:fs';
import path from 'node:path';

export const MODEL_CACHE_VERSION = 1;
export const MODEL_CACHE_FILE = 'ai-provider-hub.models-cache.json';
export const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const memCache = new Map(); // filePath -> { mtimeMs, data }

function cachePathFor(dataDir) {
  if (!dataDir || typeof dataDir !== 'string') return '';
  return path.join(dataDir, MODEL_CACHE_FILE);
}

function emptyCache() {
  return { version: MODEL_CACHE_VERSION, updatedAt: 0, entries: {} };
}

export function loadModelCache(dataDir) {
  const fp = cachePathFor(dataDir);
  if (!fp) return emptyCache();
  try {
    if (!fs.existsSync(fp)) return emptyCache();
    const stat = fs.statSync(fp);
    const cached = memCache.get(fp);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.data) return cached.data;
    const raw = fs.readFileSync(fp, 'utf8');
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || parsed.version !== MODEL_CACHE_VERSION || typeof parsed.entries !== 'object' || !parsed.entries) {
      return emptyCache();
    }
    memCache.set(fp, { mtimeMs: stat.mtimeMs, data: parsed });
    return parsed;
  } catch {
    return emptyCache();
  }
}

export function saveModelCache(dataDir, cacheObj) {
  const fp = cachePathFor(dataDir);
  if (!fp) return false;
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const payload = {
      version: MODEL_CACHE_VERSION,
      updatedAt: Date.now(),
      entries: cacheObj?.entries && typeof cacheObj.entries === 'object' ? cacheObj.entries : {},
    };
    const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, fp);
    const stat = fs.statSync(fp);
    memCache.set(fp, { mtimeMs: stat.mtimeMs, data: payload });
    return true;
  } catch {
    return false;
  }
}

export function getCachedModels(dataDir, connId, { ttlMs = MODEL_CACHE_TTL_MS, allowStale = true } = {}) {
  if (!connId) return null;
  const cache = loadModelCache(dataDir);
  const entry = cache.entries?.[connId];
  if (!entry || !Array.isArray(entry.models)) return null;
  const ageMs = Date.now() - Number(entry.cachedAt || 0);
  const stale = Number.isFinite(ttlMs) && ttlMs >= 0 ? ageMs > ttlMs : true;
  if (stale && !allowStale) return null;
  return { models: entry.models, cacheAt: entry.cacheAt || null, cachedAt: entry.cachedAt || 0, stale };
}

export function setCachedModels(dataDir, connId, models, { cacheAt = null } = {}) {
  if (!connId || !Array.isArray(models)) return false;
  const cache = loadModelCache(dataDir);
  const next = {
    version: MODEL_CACHE_VERSION,
    updatedAt: Date.now(),
    entries: {
      ...(cache.entries || {}),
      [connId]: {
        models,
        cacheAt: cacheAt || null,
        cachedAt: Date.now(),
      },
    },
  };
  return saveModelCache(dataDir, next);
}

export function invalidateModelCache(dataDir, connId = null) {
  const fp = cachePathFor(dataDir);
  if (!fp) return false;
  if (!connId) {
    memCache.delete(fp);
    try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch { /* ignore */ }
    return true;
  }
  const cache = loadModelCache(dataDir);
  if (!cache.entries || !(connId in cache.entries)) return true;
  const entries = { ...cache.entries };
  delete entries[connId];
  return saveModelCache(dataDir, { ...cache, entries });
}

export function clearMemModelCache() {
  memCache.clear();
}
