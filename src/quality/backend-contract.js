/**
 * Layer 3 Backend Contract Enforcer (Zero Mock Data / Zero Client-Memory Persistence).
 * Verifies statically that generated or modified applications:
 *  1. Do NOT store domain entities in localStorage / sessionStorage (UI preferences only).
 *  2. Do NOT store/mutate domain collections only in client-side RAM arrays without calling REST APIs.
 *  3. Wire interactive CRUD forms/actions to backend fetch('/api/...') endpoints cleanly.
 *  4. Match UI fetch('/api/...') routes with real backend route handlers.
 *  5. Persist domain data in real backend storage (SQLite / PostgreSQL / atomic data/*.json), never volatile RAM arrays.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pyVerifyBackendContract } from '../engineering/python-engine.js';

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'data', 'artifacts', '.builder', 'snapshots',
  'dist', 'build', 'coverage', '__pycache__', '.venv', '.next',
]);

// Strictly allowed UI preference keys in localStorage / sessionStorage
const UI_PREF_KEY_RE = /^(?:app[-_:]?)?(?:theme|color[-_]?scheme|dark[-_]?mode|light[-_]?mode|mode|lang|language|locale|i18n|paf[-_]?locale|dir|rtl|sidebar|nav|drawer|menu[-_]?collapsed|view[-_]?mode|layout|tab|active[-_]?tab|filter|sort|order[-_]?by|collapsed|expanded|dismissed|welcome|onboarding|tour|volume|mute|sound|font[-_]?size|pref|prefs|preferences|ui[-_]?[a-z0-9_-]*|settings[-_]?ui|cookies?[-_]?banner)(?:[-_:][a-z0-9_-]+)?$/i;

// Keys / variable identifiers that clearly denote domain entity persistence in browser storage
const ENTITY_KEY_RE = /(?:items?|products?|orders?|cart|menu|tasks?|todos?|notes?|contacts?|records?|expenses?|transactions?|budgets?|invoices?|bookings?|appointments?|patients?|leads?|customers?|clients?|users?|members?|posts?|articles?|comments?|messages?|chat[-_]?history|feed|inventory|entries?|students?|courses?|lessons?|decks?|cards?|scores?|leaderboard|app[-_]?data|db|database|store|collection|records)/i;

const DATA_APP_IDEA_RE = /(?<![\p{L}\p{N}_])(?:shop|store|commerce|ecommerce|cart|menu|order|orders|pos|crm|erp|clinic|patient|booking|appointment|invoice|expense|finance|budget|ledger|inventory|task|todo|kanban|note|journal|habit|workout|flashcard|quiz|lms|course|blog|cms|forum|community|chat|message|tracker|manager|management|database|backend|crud|api|bán hàng|cửa hàng|đơn hàng|giỏ hàng|quản lý|ghi chú|việc cần làm|chi tiêu|ngân sách|lịch hẹn|khách hàng|hóa đơn|tồn kho)(?![\p{L}\p{N}_])/iu;

const UTILITY_API_PREFIXES = new Set([
  '/api/health',
  '/api/ready',
  '/api/info',
  '/api/meta',
  '/api/auth',
  '/api/backup',
  '/api/restore',
  '/api/design-preset',
]);

async function walkProjectFiles(sourceDir) {
  const uiFiles = [];
  const backendFiles = [];

  async function walk(dir, relBase = '') {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (/\.min\.(?:js|css)$/i.test(ent.name) || /(?:^|\/)vendor\//i.test(rel)) continue;
      if (/(?:^|\/)(?:tests?|__tests__|sim-harness)\//i.test(rel) || /\.(?:test|spec)\.(?:js|mjs|cjs|ts)$/i.test(rel)) continue;

      if (/^(?:public|src\/public|frontend|client|static|views)\//i.test(rel) || /^index\.html?$/i.test(rel)) {
        if (/\.(?:html?|js|mjs|jsx|ts|tsx)$/i.test(ent.name)) uiFiles.push(rel);
      } else if (/\.(?:js|mjs|cjs)$/i.test(ent.name)) {
        backendFiles.push(rel);
      }
    }
  }

  await walk(sourceDir);
  return { uiFiles, backendFiles };
}

function extractInlineScriptsAndHtml(content, rel) {
  if (!/\.html?$/i.test(rel)) return { html: '', script: content };
  const scripts = [];
  for (const m of content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (m[1]) scripts.push(m[1]);
  }
  return { html: content, script: scripts.join('\n') };
}

function collectStringConstants(code) {
  const map = new Map();
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*['"`]([^'"`\n]{1,80})['"`]/g)) {
    map.set(m[1], m[2]);
  }
  return map;
}

function isUiPreferenceKey(key = '', contextSnippet = '') {
  const clean = String(key || '').trim();
  if (!clean) return false;
  if (UI_PREF_KEY_RE.test(clean)) return true;
  if (/(?:^|[_-])(?:theme|lang|locale|mode|prefs?|i18n|sidebar|layout|tab|filter|sort|volume|mute)$/i.test(clean)) {
    return true;
  }
  if (/^(?:token|auth_token|session_id)$/i.test(clean) && /\/api\/auth/i.test(contextSnippet)) {
    return true;
  }
  return false;
}

function detectLocalStorageTraps(uiEntries) {
  const prefKeys = new Set();
  const entityHits = [];

  for (const { rel, script } of uiEntries) {
    if (!/(?:localStorage|sessionStorage)/.test(script)) continue;
    const consts = collectStringConstants(script);

    // 1. Direct setItem(key, val)
    for (const m of script.matchAll(/\b(?:localStorage|sessionStorage)\.setItem\s*\(\s*([^,\n)]+)\s*,\s*([^)\n]+)\)/g)) {
      const rawKeyExpr = m[1].trim();
      const valExpr = m[2].trim();
      let resolvedKey = null;
      const lit = rawKeyExpr.match(/^['"`]([^'"`]+)['"`]$/);
      if (lit) resolvedKey = lit[1];
      else if (consts.has(rawKeyExpr)) resolvedKey = consts.get(rawKeyExpr);

      const snippet = script.slice(Math.max(0, m.index - 120), Math.min(script.length, m.index + 240));
      if (resolvedKey) {
        if (isUiPreferenceKey(resolvedKey, snippet)) {
          prefKeys.add(resolvedKey);
          continue;
        }
        if (ENTITY_KEY_RE.test(resolvedKey) || /JSON\.stringify/i.test(valExpr)) {
          entityHits.push({ file: rel, key: resolvedKey, detail: `localStorage/sessionStorage persists "${resolvedKey}" client-side` });
          continue;
        }
      } else {
        // Dynamic expression key: check identifier or serialized array payload
        if (isUiPreferenceKey(rawKeyExpr, snippet)) {
          prefKeys.add(rawKeyExpr);
          continue;
        }
        if (ENTITY_KEY_RE.test(rawKeyExpr) || (ENTITY_KEY_RE.test(valExpr) && /JSON\.stringify/i.test(valExpr))) {
          entityHits.push({ file: rel, key: rawKeyExpr, detail: `localStorage/sessionStorage stores domain data via ${rawKeyExpr}` });
        }
      }
    }

    // 2. Bracket write localStorage['key'] = ...
    for (const m of script.matchAll(/\b(?:localStorage|sessionStorage)\[\s*['"`]([^'"`]+)['"`]\s*\]\s*=/g)) {
      const key = m[1].trim();
      if (isUiPreferenceKey(key, script)) prefKeys.add(key);
      else entityHits.push({ file: rel, key, detail: `localStorage['${key}'] mutated directly` });
    }

    // 3. Fallback read of JSON array from localStorage without API fetch
    for (const m of script.matchAll(/JSON\.parse\s*\(\s*(?:localStorage|sessionStorage)\.getItem\s*\(\s*(['"`]([^'"`]+)['"`]|[A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g)) {
      const resolvedKey = m[2] || consts.get(m[1]) || m[1];
      if (isUiPreferenceKey(resolvedKey, script)) {
        prefKeys.add(resolvedKey);
        continue;
      }
      if (ENTITY_KEY_RE.test(resolvedKey) && !entityHits.some((e) => e.file === rel && e.key === resolvedKey)) {
        entityHits.push({ file: rel, key: resolvedKey, detail: `Loads entity list "${resolvedKey}" from browser storage` });
      }
    }
  }

  return {
    prefKeys: [...prefKeys],
    entityHits,
  };
}

function extractClientApiCalls(uiEntries) {
  const endpoints = new Set();
  let hasApiFetch = false;
  const DEFAULT_HELPERS = ['fetch', 'fetchJson', 'api', 'apiJson', 'apiCall', 'apiFetch', 'apiRequest', 'requestJson', 'httpRequest', 'request'];

  for (const { script } of uiEntries) {
    if (!script) continue;
    const consts = collectStringConstants(script);
    const helperNames = new Set(DEFAULT_HELPERS);
    for (const m of script.matchAll(/(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{[\s\S]{0,600}?(?:\bfetch\s*\(|new\s+XMLHttpRequest\b)/g)) {
      helperNames.add(m[1]);
    }
    for (const m of script.matchAll(/(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*(?:\{[\s\S]{0,600}?(?:\bfetch\s*\(|new\s+XMLHttpRequest\b)|\bfetch\s*\()/g)) {
      helperNames.add(m[1]);
    }
    const escapedHelpers = [...helperNames]
      .filter((n) => n && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n))
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const callPattern = `(?:${escapedHelpers.join('|')}|axios\\.(?:get|post|put|patch|delete))`;

    // Direct fetch('/api/...') or api('/api/items?pageSize=100') or axios.get('/api/...')
    for (const m of script.matchAll(new RegExp(`(?<![.\\w$])${callPattern}\\s*\\(\\s*[\`'"]?(?:https?:\\/\\/[^/]+)?(\\/api\\/[^\`'"?\\s$)]+)`, 'gi'))) {
      const ep = m[1].replace(/\/+$/, '');
      if (ep.length > 4) {
        endpoints.add(ep);
        hasApiFetch = true;
      }
    }
    // Template literal fetch(`/api/${...}`) or api(`/api/${...}`) or api(`/api/items?${params}`)
    for (const m of script.matchAll(new RegExp(`(?<![.\\w$])${callPattern}\\s*\\(\\s*\`(\\/api\\/[^\`$]*)\\$\\{`, 'gi'))) {
      const ep = m[1].split('?')[0].replace(/\/+$/, '');
      if (ep.length > 4) endpoints.add(ep);
      hasApiFetch = true;
    }
    // Const variable e.g. const url = '/api/contacts'; ... fetch(url)
    for (const [varName, val] of consts.entries()) {
      if (val.startsWith('/api/')) {
        const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?<![.\\w$])${callPattern}\\s*\\(\\s*${escaped}\\b|(?<![.\\w$])${callPattern}\\s*\\(\\s*\`\\$\\{${escaped}\\}`).test(script)) {
          const ep = val.split('?')[0].replace(/\/+$/, '');
          if (ep.length > 4) endpoints.add(ep);
          hasApiFetch = true;
        }
      }
    }
  }

  return { endpoints: [...endpoints], hasApiFetch };
}

function extractBackendSignals(backendEntries) {
  const fullCode = backendEntries.map((e) => e.content).join('\n');
  const routeStrings = new Set();
  for (const m of fullCode.matchAll(/['"`](\/api\/[a-z0-9_/:.-]+)['"`]/gi)) {
    routeStrings.add(m[1].replace(/\/+$/, ''));
  }

  const hasSqlite = /from\s+['"]node:sqlite['"]|require\s*\(\s*['"]node:sqlite['"]\s*\)|\bDatabaseSync\b|better-sqlite3|\bsqlite3\b|CREATE\s+TABLE|INSERT\s+INTO/i.test(fullCode);
  const hasPostgres = /\bfrom\s+['"]pg['"]|require\s*\(\s*['"]pg['"]\s*\)|\bprisma\b|\bdrizzle-orm\b|\bmongoose\b/i.test(fullCode);
  const hasFileWriteFn = /(?:fs\.promises\.)?(?:writeFileSync|writeFile|appendFileSync|appendFile|renameSync|rename|createWriteStream)\s*\(/i.test(fullCode);
  const hasDataPathHints = /\b(?:DATA_DIR|DB_PATH|SQLITE_PATH|ITEMS_FILE|DATA_FILE|STORE_PATH)\b|['"][^'"]*(?:data\/|\.json\b|\.db\b|\.sqlite\b)/i.test(fullCode);
  const hasJsonFilePersistence = hasFileWriteFn && hasDataPathHints;

  const persistenceType = hasSqlite ? 'sqlite' : (hasPostgres ? 'postgres' : (hasJsonFilePersistence ? 'file' : 'none'));
  const hasPersistence = persistenceType !== 'none';

  const supportsDynamicEntities = (
    /ALLOWED_ENTITIES|resolveEntity|\/api\/:entity|\^\\\/api\\\/\(\[a-z0-9_-]\+\)/i.test(fullCode)
    && hasPersistence
  );

  const hasApiMutationRoutes = /(?:app|router)\.(?:post|put|patch|delete)\s*\(\s*['"`]\/api\/|(?:req\.method\s*===?\s*['"](?:POST|PUT|PATCH|DELETE)['"][\s\S]{0,160}\/api\/|\/api\/[\s\S]{0,160}req\.method\s*===?\s*['"](?:POST|PUT|PATCH|DELETE)['"])/i.test(fullCode);

  const serverMemoryArrays = [];
  for (const { rel, content } of backendEntries) {
    for (const m of content.matchAll(/\b(?:const|let|var)\s+(items|menu|cart|products|orders|notes|tasks|finances|inventory|staff|users|contacts|records|expenses|transactions|posts|articles|messages|bookings|invoices|leads|patients|entries|feed|scores|checks|media)\s*=\s*(?:\[\s*\]|new\s+Map\s*\(\)|new\s+Set\s*\(\)|\[[\s\S]{0,200}\])/gi)) {
      if (!hasPersistence) {
        serverMemoryArrays.push(`${rel}:${m[1]}`);
      }
    }
  }

  return {
    routeStrings: [...routeStrings],
    hasSqlite,
    hasPostgres,
    hasJsonFilePersistence,
    hasPersistence,
    persistenceType,
    supportsDynamicEntities,
    hasApiMutationRoutes,
    serverMemoryArrays: [...new Set(serverMemoryArrays)],
  };
}

function isSearchOrFilterFormOnly(formHtml = '', fullHtml = '') {
  const formBody = formHtml.toLowerCase();
  if (/method\s*=\s*["']get["']/i.test(formBody)) return true;
  if (/(?:id|class|role)\s*=\s*["'][^"']*(?:search|filter)[^"']*["']/i.test(formBody)
    && !/(?<![\p{L}\p{N}_])(?:create|add|save|submit|new|order|checkout|book|post|send|create|tạo|thêm|lưu|gửi)(?![\p{L}\p{N}_])/iu.test(formBody)) {
    return true;
  }
  return false;
}

/**
 * Verify static backend-first architecture contract for a project directory.
 */
export async function verifyRealBackendContract(sourceDir, { idea = '', blueprint = null, strict = false } = {}) {
  const { uiFiles, backendFiles } = await walkProjectFiles(sourceDir);

  const uiEntries = [];
  let combinedHtml = '';
  let combinedUiScript = '';
  for (const rel of uiFiles.slice(0, 40)) {
    const content = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (!content) continue;
    const { html, script } = extractInlineScriptsAndHtml(content, rel);
    if (html) combinedHtml += `\n${html}`;
    if (script) combinedUiScript += `\n${script}`;
    uiEntries.push({ rel, html, script });
  }

  const backendEntries = [];
  for (const rel of backendFiles.slice(0, 40)) {
    const content = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
    if (!content) continue;
    backendEntries.push({ rel, content });
  }

  const ls = detectLocalStorageTraps(uiEntries);
  const clientApi = extractClientApiCalls(uiEntries);
  const backend = extractBackendSignals(backendEntries);

  // Detect forms in UI
  const forms = [...combinedHtml.matchAll(/<form\b[\s\S]*?<\/form>/gi)].map((m) => m[0]);
  const nonFilterForms = forms.filter((f) => !isSearchOrFilterFormOnly(f, combinedHtml));
  const hasSubmitOrCrudHandler = nonFilterForms.length > 0
    || /addEventListener\s*\(\s*['"]submit['"]/i.test(combinedUiScript)
    || /\bonsubmit\s*=/i.test(`${combinedHtml}\n${combinedUiScript}`);

  // Detect client-side entity arrays mutated via push/unshift without API calls
  const clientMemoryArrays = [];
  for (const { rel, script } of uiEntries) {
    if (!script) continue;
    for (const m of script.matchAll(/\b(?:const|let|var)\s+(items|products|orders|tasks|notes|todos|contacts|records|expenses|transactions|posts|articles|messages|bookings|invoices|leads|patients|inventory|entries|users|cards|students|courses)\s*=\s*(?:JSON\.parse\s*\(\s*(?:localStorage|sessionStorage)|\[\s*\]|\[[^\]]*\])/gi)) {
      const varName = m[1];
      const mutates = new RegExp(`\\b${varName}\\s*\\.\\s*(?:push|unshift|splice)\\s*\\(`).test(script);
      if (mutates && !clientApi.hasApiFetch) {
        clientMemoryArrays.push(`${rel}:${varName}`);
      }
    }
  }

  // Match client endpoints against server routes
  const declaredBlueprintPrefixes = (blueprint?.api || [])
    .map((ep) => String(ep?.path || '').split(':')[0].replace(/\/+$/, ''))
    .filter(Boolean);
  const missingEndpoints = [];
  for (const ep of clientApi.endpoints) {
    if (UTILITY_API_PREFIXES.has(ep) || ep.startsWith('/api/auth/')) continue;
    const base = ep.split('/').slice(0, 3).join('/'); // /api/<resource>
    const foundDirect = backend.routeStrings.some((r) => (
      r === ep
      || r === base
      || ep.startsWith(`${r}/`)
      || r.startsWith(`${ep}/`)
    ));
    const foundBp = declaredBlueprintPrefixes.some((r) => ep.startsWith(r));
    if (!foundDirect && !foundBp && !backend.supportsDynamicEntities) {
      missingEndpoints.push(ep);
    }
  }

  const isDataIdea = Boolean(strict || DATA_APP_IDEA_RE.test(String(idea || '')) || (blueprint?.entities?.length > 0));
  const hasAnySignals = (
    ls.entityHits.length > 0
    || clientMemoryArrays.length > 0
    || backend.serverMemoryArrays.length > 0
    || nonFilterForms.length > 0
    || clientApi.hasApiFetch
    || backend.hasApiMutationRoutes
    || backend.hasPersistence
    || isDataIdea
  );

  // If starter skeleton (e.g. hello-ai-app with only /health + welcome HTML) and not strict/data idea -> NOT_APPLICABLE
  if (!hasAnySignals) {
    return {
      ok: true,
      applicable: false,
      status: 'NOT_APPLICABLE',
      issues: [],
      issueCodes: [],
      metrics: {
        uiFilesCount: uiFiles.length,
        backendFilesCount: backendFiles.length,
        hasDbPersistence: false,
        hasJsonFilePersistence: false,
        persistenceType: 'none',
        hasApiMutationRoutes: false,
        uiFetchEndpoints: clientApi.endpoints,
        missingEndpoints: [],
        localStorageEntityKeys: [],
        localStoragePrefKeys: ls.prefKeys,
        clientMemoryArrays: [],
        serverMemoryArrays: [],
        formsCount: forms.length,
        formsWithApiFetch: true,
      },
      summary: 'Backend contract check not applicable for static/health-only skeleton.',
    };
  }

  const issues = [];

  for (const hit of ls.entityHits) {
    issues.push({
      code: 'LOCALSTORAGE_DATA_TRAP',
      severity: 'error',
      file: hit.file,
      detail: `${hit.detail}. Domain data must persist on the backend via /api/... + SQLite or data/*.json; browser storage is reserved for UI preferences only.`,
    });
  }

  if (clientMemoryArrays.length > 0) {
    issues.push({
      code: 'CLIENT_MEMORY_ARRAY_TRAP',
      severity: 'error',
      file: clientMemoryArrays[0].split(':')[0],
      detail: `Frontend mutates in-memory array(s) (${clientMemoryArrays.join(', ')}) instead of calling backend REST APIs.`,
    });
  }

  if (hasSubmitOrCrudHandler && !clientApi.hasApiFetch && (isDataIdea || backendFiles.length > 0 || nonFilterForms.length > 0)) {
    issues.push({
      code: 'FORM_MISSING_API_CALL',
      severity: 'error',
      file: uiFiles[0] || 'public/index.html',
      detail: 'Interactive form / submit handler in UI has no fetch("/api/...") call to persist changes on the backend.',
    });
  }

  if (missingEndpoints.length > 0 && (backendFiles.length > 0 || strict)) {
    issues.push({
      code: 'UI_API_ROUTE_MISMATCH',
      severity: 'error',
      file: backendFiles[0] || 'src/server.js',
      detail: `Frontend calls backend route(s) missing from server implementation: ${missingEndpoints.join(', ')}.`,
    });
  }

  if (backend.serverMemoryArrays.length > 0) {
    issues.push({
      code: 'SERVER_MEMORY_ONLY_TRAP',
      severity: 'error',
      file: backend.serverMemoryArrays[0].split(':')[0],
      detail: `Server stores data only in volatile RAM array(s) (${backend.serverMemoryArrays.join(', ')}) without SQLite or atomic data/*.json disk persistence.`,
    });
  }

  if ((isDataIdea || strict) && (backendFiles.length > 0 || strict) && (backend.hasApiMutationRoutes || hasSubmitOrCrudHandler) && !backend.hasPersistence && !backend.serverMemoryArrays.length) {
    issues.push({
      code: 'NO_DB_PERSISTENCE',
      severity: 'error',
      file: backendFiles[0] || 'src/server.js',
      detail: 'Data/CRUD application lacks SQLite (node:sqlite DatabaseSync) or atomic disk persistence (data/*.json).',
    });
  }

  // Detect fake 0-byte SQLite/DB stub file creation without real SQLite usage
  const allBackendText = backendEntries.map((b) => b.content).join('\n');
  if (/writeFileSync\s*\([^)]*(?:DB_FILE|\.db|\.sqlite)[^)]*,\s*['"]{2}/i.test(allBackendText) && !backend.hasSqlite) {
    issues.push({
      code: 'FAKE_EMPTY_DB_FILE',
      severity: 'error',
      file: backendFiles[0] || 'src/server.js',
      detail: 'Server creates an empty 0-byte .db/.sqlite stub file without using node:sqlite or a real database driver.',
    });
  }

  // Detect no-op checkAuth stub that always returns true
  if (/function\s+checkAuth\s*\([^)]*\)\s*\{[\s\S]{0,180}return\s+true\s*;?\s*\}/i.test(allBackendText) && !/return\s+false/i.test(allBackendText)) {
    issues.push({
      code: 'FAKE_NOOP_AUTH',
      severity: 'warning',
      file: backendFiles[0] || 'src/server.js',
      detail: 'checkAuth() stub always returns true without validating credentials or tokens.',
    });
  }

  // Detect POST /api/<resource> handlers that return 201/200 without calling any save/write/DB persistence
  for (const { rel, content } of backendEntries) {
    for (const pm of content.matchAll(/pathname\s*===\s*([A-Z0-9_]+|['"]\/api\/[a-z0-9_-]+['"])\s*&&\s*req\.method\s*===\s*['"]POST['"]/gi)) {
      const startIdx = pm.index || 0;
      const block = content.slice(startIdx, startIdx + 900);
      const returnsSuccess = /json\s*\(\s*res\s*,\s*20[01]/.test(block);
      const persistsInBlock = /(?:save[A-Z]\w*|writeFile|renameSync|INSERT\s+INTO|UPDATE\s+|\.run\s*\(|\.exec\s*\()/i.test(block);
      if (returnsSuccess && !persistsInBlock) {
        issues.push({
          code: 'UNPERSISTED_POST_ROUTE',
          severity: 'error',
          file: rel,
          detail: `POST handler (${pm[1]}) returns 200/201 without persisting data to disk or database.`,
        });
      }
    }
  }

  // Load blueprint.json when caller did not supply one (enables payload/shape parity checks)
  let effectiveBlueprint = blueprint;
  if (!effectiveBlueprint) {
    for (const bpRel of ['metadata/blueprint.json', 'blueprint.json']) {
      try {
        const parsedBp = JSON.parse(await fs.readFile(path.join(sourceDir, bpRel), 'utf8'));
        if (parsedBp && Array.isArray(parsedBp.entities)) {
          effectiveBlueprint = parsedBp;
          break;
        }
      } catch { /* ignore */ }
    }
  }

  // Detect client-server GET response shape mismatch:
  // Server returns paginated object ({ items, total, ... } / { ...out, stats }) while client iterates parsed JSON directly as an array.
  const serverReturnsPaginatedObj = /(?:sendJson|res\.json)\s*\([^)]*\{[\s\S]{0,120}(?:\.\.\.out\b|\bitems\s*[:,]|\bitems\s*\})/i.test(allBackendText)
    && /listRecords\s*\(|pageSize|totalPages|\bstats\s*:/i.test(allBackendText);
  if (serverReturnsPaginatedObj) {
    for (const { rel, script } of uiEntries) {
      if (!script) continue;
      for (const fm of script.matchAll(/(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+fetch\s*\(\s*['"`](\/api\/[a-z0-9_-]+)(?:\?[^'"`]*)?['"`]\s*\)\s*;?[\s\S]{0,160}?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+\1\.json\s*\(\s*\)/gi)) {
        const ep = fm[2];
        if (UTILITY_API_PREFIXES.has(ep) || ep.startsWith('/api/auth/')) continue;
        const jsonVar = fm[3];
        const after = script.slice((fm.index || 0) + fm[0].length, (fm.index || 0) + fm[0].length + 500);
        const escapedVar = jsonVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const usesDirectlyAsArray = new RegExp(`\\b${escapedVar}\\s*\\.\\s*(?:forEach|map|filter|reduce|some|every|find)\\s*\\(`).test(after);
        const unwrapsItems = new RegExp(`\\b${escapedVar}\\s*\\.\\s*(?:items|data|rows|results)\\b|Array\\.isArray\\s*\\(\\s*${escapedVar}\\s*\\)`).test(after);
        if (usesDirectlyAsArray && !unwrapsItems) {
          issues.push({
            code: 'API_RESPONSE_SHAPE_MISMATCH',
            severity: 'error',
            file: rel,
            detail: `${rel} calls array method directly on JSON from GET ${ep} (variable "${jsonVar}"), but backend returns a paginated object ({ items, total, ... }). Use "Array.isArray(data) ? data : (data.items || [])".`,
          });
        }
      }
    }
  }

  // Detect client-server POST payload required-field mismatch against blueprint entities
  const validatesBlueprintBody = /validatePayload\s*\(\s*targetEntity\s*,\s*body/i.test(allBackendText);
  if (validatesBlueprintBody && Array.isArray(effectiveBlueprint?.entities) && effectiveBlueprint.entities.length > 0) {
    const entityByName = new Map(
      effectiveBlueprint.entities
        .filter((e) => e?.name && Array.isArray(e?.fields))
        .map((e) => [String(e.name).toLowerCase(), e]),
    );
    const primaryEntity = effectiveBlueprint.entities[0];
    for (const { rel, script } of uiEntries) {
      if (!script) continue;
      for (const fm of script.matchAll(/fetch\s*\(\s*['"`]\/api\/([a-z0-9_-]+)['"`]\s*,\s*\{[\s\S]{0,300}?method\s*:\s*['"]POST['"][\s\S]{0,300}?body\s*:\s*JSON\.stringify\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*|\{[\s\S]{1,400}?\})\s*\)/gi)) {
        const resName = String(fm[1] || '').toLowerCase();
        if (['meta', 'backup', 'restore', 'design-preset', 'auth'].includes(resName)) continue;
        const entity = resName === 'items' ? primaryEntity : entityByName.get(resName);
        if (!entity || !Array.isArray(entity.fields)) continue;
        const requiredFields = entity.fields
          .filter((f) => f && f.name && f.required === true && !f.auto && !f.default && f.type !== 'id')
          .map((f) => String(f.name));
        if (!requiredFields.length) continue;
        let objBody = fm[2].trim();
        if (!objBody.startsWith('{')) {
          const escapedPayloadVar = objBody.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const before = script.slice(Math.max(0, (fm.index || 0) - 900), fm.index || 0);
          const declMatches = [...before.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${escapedPayloadVar}\\s*=\\s*\\{([\\s\\S]{1,500}?)\\}`, 'g'))];
          if (!declMatches.length) continue;
          objBody = `{${declMatches[declMatches.length - 1][1]}}`;
        }
        // Skip dynamic spread objects or Object.fromEntries
        if (/\.\.\./.test(objBody) || /Object\.fromEntries/i.test(objBody)) continue;
        const sentKeys = new Set();
        for (const km of objBody.matchAll(/(?:^|[,{\s])['"]?([A-Za-z_$][A-Za-z0-9_$]*)['"]?\s*(?::|,|\})/g)) {
          if (km[1]) sentKeys.add(km[1]);
        }
        if (!sentKeys.size) continue;
        const missingReq = requiredFields.filter((f) => !sentKeys.has(f));
        if (missingReq.length > 0) {
          issues.push({
            code: 'API_PAYLOAD_FIELD_MISMATCH',
            severity: 'error',
            file: rel,
            detail: `${rel} sends POST /api/${fm[1]} with keys [${[...sentKeys].join(', ')}] missing required entity field(s) [${missingReq.join(', ')}] (expected by src/server.js / blueprint.json).`,
          });
        }
      }
    }
  }

  let pythonContract = null;
  try {
    const pyRes = await pyVerifyBackendContract(sourceDir, { timeoutMs: 5_000 });
    if (pyRes?.ok && pyRes.data) {
      pythonContract = {
        engine: 'python',
        schemaVersion: pyRes.schemaVersion,
        serverRouteCount: pyRes.data.serverRouteCount,
        clientApiCallCount: pyRes.data.clientApiCallCount,
        payloadHints: pyRes.data.payloadHints || {},
        sqliteRowsBugs: pyRes.data.sqliteRowsBugs || [],
        missingEndpoints: pyRes.data.missingEndpoints || [],
        evidenceLevel: pyRes.evidenceLevel || 'INFERRED',
      };
      for (const file of pyRes.data.sqliteRowsBugs || []) {
        if (!issues.some((i) => i.code === 'SQLITE_ROWS_BUG' && i.file === file)) {
          issues.push({
            code: 'SQLITE_ROWS_BUG',
            severity: 'error',
            file,
            detail: `${file} accesses .all().rows — node:sqlite .all() returns an array directly.`,
          });
        }
      }
    }
  } catch { /* JS backend contract check remains complete */ }

  const finalHasErrors = issues.some((i) => i.severity === 'error');
  const finalIssueCodes = [...new Set(issues.map((i) => i.code))];

  return {
    ok: !finalHasErrors,
    applicable: true,
    status: finalHasErrors ? 'FAIL' : 'PASS',
    issues,
    issueCodes: finalIssueCodes,
    metrics: {
      uiFilesCount: uiFiles.length,
      backendFilesCount: backendFiles.length,
      hasDbPersistence: backend.hasSqlite || backend.hasPostgres,
      hasJsonFilePersistence: backend.hasJsonFilePersistence,
      persistenceType: backend.persistenceType,
      hasApiMutationRoutes: backend.hasApiMutationRoutes,
      uiFetchEndpoints: clientApi.endpoints,
      missingEndpoints,
      localStorageEntityKeys: ls.entityHits.map((e) => e.key),
      localStoragePrefKeys: ls.prefKeys,
      clientMemoryArrays,
      serverMemoryArrays: backend.serverMemoryArrays,
      formsCount: forms.length,
      formsWithApiFetch: !hasSubmitOrCrudHandler || clientApi.hasApiFetch,
    },
    ...(pythonContract ? { pythonContract } : {}),
    summary: finalHasErrors
      ? `Backend contract violation (${finalIssueCodes.join(', ')}): ${issues.slice(0, 3).map((i) => i.detail).join(' | ')}`
      : `Real backend persistence (${backend.persistenceType}) and UI-to-API contract verified.`,
  };
}

export default {
  verifyRealBackendContract,
};
