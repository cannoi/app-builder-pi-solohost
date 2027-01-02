/**
 * Blueprint vs Actual Source Contract Verification.
 * Prevents stale or misclassified blueprints (e.g. a zero-knowledge WebCrypto Password Manager
 * tagged with `industry: "tasks"` / `/api/tasks`) from forcing Backend QA to fail and block Preview.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

async function readIfExists(abs) {
  try {
    return await fs.readFile(abs, 'utf8');
  } catch {
    return null;
  }
}

async function listSourceTexts(sourceDir, rels) {
  const out = [];
  for (const rel of rels) {
    const txt = await readIfExists(path.join(sourceDir, rel));
    if (txt != null) out.push({ rel, txt });
  }
  return out;
}

/**
 * Inspect actual source code to classify architecture and detect blueprint mismatches.
 */
export async function verifyBlueprintAgainstSource(sourceDir, blueprint = null) {
  let bp = blueprint;
  let bpSource = null;
  if (!bp) {
    for (const rel of ['metadata/blueprint.json', 'blueprint.json']) {
      const raw = await readIfExists(path.join(sourceDir, rel));
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        bp = parsed?.blueprint || parsed;
        bpSource = rel;
        if (bp) break;
      } catch { /* ignore invalid */ }
    }
  }

  const pkgRaw = await readIfExists(path.join(sourceDir, 'package.json'));
  let pkg = {};
  try { pkg = pkgRaw ? JSON.parse(pkgRaw) : {}; } catch { pkg = {}; }

  const serverFiles = await listSourceTexts(sourceDir, [
    'server.js', 'src/server.js', 'index.js', 'src/index.js',
    'app.js', 'src/app.js', 'src/routes.js', 'src/api.js',
  ]);
  const clientFiles = await listSourceTexts(sourceDir, [
    'public/app.js', 'public/script.js', 'public/crypto.js', 'public/db.js',
    'public/index.html', 'index.html', 'src/App.jsx', 'src/main.jsx',
  ]);

  const serverBlob = serverFiles.map((f) => f.txt).join('\n');
  const clientBlob = clientFiles.map((f) => f.txt).join('\n');
  const pkgBlob = `${pkg.name || ''} ${pkg.description || ''} ${Object.keys(pkg.dependencies || {}).join(' ')}`;

  const apiRouteMatches = [...serverBlob.matchAll(/\/api\/([a-z0-9_/-]+)/gi)].map((m) => `/api/${m[1]}`);
  const nonHealthApiRoutes = [...new Set(apiRouteMatches.filter((r) => !/^\/api\/(?:health|ready)$/i.test(r)))];
  const hasRealApiRoutes = nonHealthApiRoutes.length > 0;

  const hasServerDb = /\bsqlite3?\b|better-sqlite|node:sqlite|DatabaseSync|CREATE TABLE|pg\.Pool|mysql2|mongoose|prisma/i.test(`${serverBlob}\n${pkgBlob}`);
  const hasSpaFallback = /app\.get\(\s*['"]\*['"]|sendFile\([^)]*index\.html/i.test(serverBlob);
  const hasWebCrypto = /crypto\.subtle|SubtleCrypto|PBKDF2|AES-GCM/i.test(clientBlob);
  const hasIndexedDb = /indexedDB\.open|IDBDatabase|objectStoreNames/i.test(clientBlob);
  const isClientVault = (hasWebCrypto || hasIndexedDb) && !hasRealApiRoutes && !hasServerDb;

  let actualKind = 'static-web';
  if (hasRealApiRoutes && hasServerDb) actualKind = 'database-backed';
  else if (hasRealApiRoutes) actualKind = 'full-stack';
  else if (serverFiles.length > 0) actualKind = isClientVault ? 'client-vault' : 'frontend-only';

  const bpEntities = Array.isArray(bp?.entities) ? bp.entities.map((e) => String(e?.tableName || e?.name || '').toLowerCase()).filter(Boolean) : [];
  const bpApiPaths = Array.isArray(bp?.api) ? bp.api.map((a) => String(a?.path || '')).filter(Boolean) : [];
  const bpExpectsCrudApi = bpEntities.length > 0 || bpApiPaths.some((p) => p.startsWith('/api/') && !/^\/api\/(?:health|ready)$/i.test(p));

  let mismatch = null;
  if (bp && bpExpectsCrudApi && !hasRealApiRoutes) {
    mismatch = {
      code: 'BLUEPRINT_SOURCE_MISMATCH',
      reason: `Blueprint expects backend API/entities (${[...bpEntities, ...bpApiPaths].slice(0, 4).join(', ')}), but actual source (${actualKind}) has no /api/* CRUD routes${isClientVault ? ' and implements client-side WebCrypto/IndexedDB storage' : ''}.`,
      blueprintSource: bpSource,
      expectedByBlueprint: { industry: bp?.industry || null, entities: bpEntities, apiPaths: bpApiPaths },
      actualKind,
    };
  }

  return {
    ok: !mismatch,
    actualKind,
    hasRealApiRoutes,
    nonHealthApiRoutes,
    hasServerDb,
    hasSpaFallback,
    hasWebCrypto,
    hasIndexedDb,
    isClientVault,
    mismatch,
    blueprint: bp,
  };
}

/**
 * Security audit specifically for client-side WebCrypto / IndexedDB vaults (e.g. Password Manager).
 */
export async function verifyClientVaultSecurity(sourceDir) {
  const files = await listSourceTexts(sourceDir, [
    'server.js', 'src/server.js',
    'public/crypto.js', 'public/db.js', 'public/app.js', 'public/script.js', 'public/index.html',
  ]);
  const findings = [];
  const clientBlob = files.filter((f) => f.rel.startsWith('public/')).map((f) => f.txt).join('\n');
  const serverBlob = files.filter((f) => !f.rel.startsWith('public/')).map((f) => f.txt).join('\n');

  const usesAesGcm = /AES-GCM/i.test(clientBlob);
  const usesPbkdf2 = /PBKDF2/i.test(clientBlob);
  const iterMatches = [...clientBlob.matchAll(/iterations\s*:\s*(\d+)/gi)].map((m) => Number(m[1]));
  const minKdfIterations = iterMatches.length ? Math.min(...iterMatches) : 0;
  if (usesPbkdf2 && minKdfIterations > 0 && minKdfIterations < 100000) {
    findings.push({ severity: 'medium', code: 'WEAK_KDF_ITERATIONS', message: `PBKDF2 iterations (${minKdfIterations}) below 100,000.` });
  }

  const hasAutoLock = /auto.?lock|inactivity|lockTimeout|idleTimer|lockVault/i.test(clientBlob);
  const hasClipboardClear = /clipboard|writeText/i.test(clientBlob);
  const hasIndexedDbErrorHandling = /onerror|try\s*\{[\s\S]*indexedDB/i.test(clientBlob);
  const hasImportValidation = /JSON\.parse|importVault|validateVault/i.test(clientBlob);
  const hasUnsafeInnerHtmlImport = /innerHTML\s*=[\s\S]{0,80}(?:entry|item|vault|record|imported)/i.test(clientBlob);
  if (hasUnsafeInnerHtmlImport) {
    findings.push({ severity: 'high', code: 'UNTRUSTED_IMPORT_XSS', message: 'Potential innerHTML sink using vault/imported record fields without escaping.' });
  }
  const hasCsp = /Content-Security-Policy/i.test(serverBlob);
  const hasXFrame = /X-Frame-Options|frame-ancestors/i.test(serverBlob);

  return {
    ok: findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length === 0,
    usesAesGcm,
    usesPbkdf2,
    minKdfIterations,
    hasAutoLock,
    hasClipboardClear,
    hasIndexedDbErrorHandling,
    hasImportValidation,
    hasCsp,
    hasXFrame,
    findings,
  };
}
