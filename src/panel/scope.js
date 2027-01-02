/**
 * v1.26.3 — Dynamic Workspace Permissions & Scope Helpers.
 *  - Workspace-level permission decides actual read/write access inside the project workspace.
 *  - Task scope (`focusPaths` / `allowedPaths`) is advisory guidance, never a hard boundary that
 *    triggers ALLOWED_SCOPE_VIOLATION on valid in-workspace files.
 *  - Strictly blocks `.git/`, `.env` secrets, `.ssh/`, `node_modules/`, keys/credentials, and
 *    any outside-workspace / path-traversal target.
 */
import path from 'node:path';

export const FORBIDDEN = [
  /(^|\/)\.env(?:\.(?!example$|sample$|template$).*)?$/i,
  /(^|\/)\.(?:git|svn|hg)(?:\/|$)/i,
  /(^|\/)node_modules(?:\/|$)/i,
  /(^|\/)\.ssh(?:\/|$)/i,
  /(^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(?:secrets?|credentials?)\.(?:json|ya?ml|toml|env|txt|ini)$/i,
  /(^|\/)service[-_]?account.*\.json$/i,
  /(^|\/)docker\.sock$/i,
  /(^|\/)(?:workspace|projects)\//i,
];

const PATH_RE = /(?:^|[\s(@'"`])((?:\.{0,2}\/)?(?:[A-Za-z0-9_.\-]+\/)*[A-Za-z0-9_.\-]+\.(?:m?js|cjs|jsx|tsx?|json|html?|css|ya?ml|md))(?::\d+(?::\d+)?)?(?=[\s)'"`:,;]|$)/g;

export function isOutsideWorkspacePath(rawPath, workspaceRoot = null) {
  const s = String(rawPath || '').replace(/\\/g, '/').trim();
  if (!s) return true;
  if (/^[a-z]+:\/\//i.test(s)) return true;
  const parts = s.replace(/^\.\//, '').split('/');
  if (parts.includes('..')) return true;
  if (s.startsWith('/') || /^[A-Za-z]:\//.test(s)) {
    if (!workspaceRoot) return true;
    const rootAbs = path.resolve(String(workspaceRoot));
    const targetAbs = path.resolve(s);
    const rel = path.relative(rootAbs, targetAbs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  }
  return false;
}

export function normalizeRelPath(p, projectMarkers = ['/src/', '/public/', '/tests/']) {
  let s = String(p || '').replace(/\\/g, '/').trim();
  if (/^[a-z]+:\/\//i.test(s)) return null;
  if (s.startsWith('/') || /^[A-Za-z]:\//.test(s)) {
    // absolute path: keep the tail from the first well-known project directory
    let best = -1;
    for (const marker of projectMarkers) {
      const i = s.lastIndexOf(marker);
      if (i >= 0 && (best < 0 || i < best)) best = i;
    }
    const m = s.match(/\/(package\.json|index\.js|server\.js)$/);
    if (best >= 0) s = s.slice(best + 1);
    else if (m) s = m[1];
    else return null;
  }
  s = s.replace(/^\.\//, '');
  if (!s || s.split('/').includes('..')) return null;
  if (FORBIDDEN.some((re) => re.test(s))) return null;
  return s;
}

const NON_FILE_NAMES = new Set([
  'node.js', 'next.js', 'react.js', 'vue.js', 'express.js', 'chart.js',
  'three.js', 'nuxt.js', 'nest.js', 'alpine.js', 'electron.js', 'd3.js', 'p5.js',
]);

export function extractErrorFilePaths(...texts) {
  const out = new Set();
  for (const t of texts) {
    const str = typeof t === 'string' ? t : JSON.stringify(t ?? '');
    PATH_RE.lastIndex = 0;
    let m;
    while ((m = PATH_RE.exec(str))) {
      const rel = normalizeRelPath(m[1]);
      if (rel && !/^node:/.test(rel) && !NON_FILE_NAMES.has(rel.toLowerCase())) out.add(rel);
      if (out.size >= 12) return [...out];
    }
  }
  return [...out];
}

/**
 * Reconcile guessed paths in scope.allowedPaths (e.g. "server.js" planned before project creation)
 * against the real files on disk (e.g. "src/server.js"). Never widens wildcards and only resolves
 * an entry when that literal path does NOT exist in projectFiles and an unambiguous suffix match exists.
 */
export function reconcileAllowedPaths(scope = {}, projectFiles = []) {
  const allowed = Array.isArray(scope?.allowedPaths) ? [...scope.allowedPaths] : [];
  if (!allowed.length || allowed.includes('**/*') || allowed.includes('*') || !Array.isArray(projectFiles) || !projectFiles.length) {
    return { ...scope, allowedPaths: allowed, reconciledAliases: [] };
  }
  const cleanFiles = projectFiles.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const resolved = [];
  const reconciledAliases = [];

  for (const rawPat of allowed) {
    const pat = String(rawPat || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!pat) continue;
    resolved.push(pat);
    if (/[*?{\[]/.test(pat)) continue;
    if (FORBIDDEN.some((re) => re.test(pat))) continue;
    const suffix = `/${pat}`;
    const matches = cleanFiles.filter((f) => f !== pat && f.endsWith(suffix) && !FORBIDDEN.some((re) => re.test(f)));
    for (const match of matches) {
      if (!resolved.includes(match)) resolved.push(match);
      if (!reconciledAliases.some((a) => a.from === pat && a.to === match)) {
        reconciledAliases.push({ from: pat, to: match });
      }
    }
  }
  return {
    ...scope,
    allowedPaths: [...new Set(resolved)],
    reconciledAliases,
  };
}

/** Returns a NEW scope object; never adds forbidden paths. */
const BACKEND_ERROR_RE = /PREVIEW_FAILED|API_ROUNDTRIP_FAILED|NO_DB_PERSISTENCE|Cannot\s+(?:POST|GET|PUT|DELETE|PATCH)\s+\/api\/|\b404\b[^\n]*\/api\/|SQLITE_ERROR|EADDRINUSE|\/health\b/i;
const FRONTEND_DOM_ERROR_RE = /HTML\/JS DOM ID mismatch|DOM ID mismatch|IDs referenced by JS are missing from HTML|getElementById|querySelector|missing from HTML|missing from JS|public\/(?:index\.html|app\.js|styles\.css)/i;
const BACKEND_ENTRYPOINTS = ['src/server.js', 'server.js', 'src/routes.js', 'src/api.js', 'src/db.js'];
const FRONTEND_ENTRYPOINTS = ['public/index.html', 'public/app.js', 'public/styles.css'];

export function classifyErrorLayer(text = '') {
  const s = String(text || '');
  const isFrontendDom = FRONTEND_DOM_ERROR_RE.test(s);
  const isBackend = BACKEND_ERROR_RE.test(s);
  if (isFrontendDom && !isBackend) return 'frontend';
  if (/SQLITE_ERROR|SQLITE_READONLY|NO_DB_PERSISTENCE|database|schema|migration/i.test(s)) return 'database';
  if (isBackend) return 'backend';
  if (/MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|package\.json|npm\s+/i.test(s)) return 'dependency';
  if (/Dockerfile|docker-compose|solohost|config_options/i.test(s)) return 'config';
  return 'unknown';
}

export function expandAllowedPaths(scope = {}, { builderMode = '', evidence = null, errorTexts = [], existsFn = null, allowEvidenceExpand = false } = {}) {
  const allowed = Array.isArray(scope?.allowedPaths) ? [...scope.allowedPaths] : [];
  if (!allowEvidenceExpand) return { ...scope, allowedPaths: allowed };
  const repair = builderMode === 'DIAGNOSE_AND_FIX' || Boolean(evidence);
  if (!repair) return { ...scope, allowedPaths: allowed };
  if (allowed.includes('**/*') || allowed.includes('**')) return { ...scope, allowedPaths: allowed };
  const rawSignals = [evidence?.summary, evidence?.errors, evidence?.failedChecks, ...errorTexts];
  const found = extractErrorFilePaths(...rawSignals);
  const combinedText = rawSignals.map((x) => (typeof x === 'string' ? x : JSON.stringify(x ?? ''))).join(' ');
  const isFrontendDom = FRONTEND_DOM_ERROR_RE.test(combinedText);
  const isBackend = BACKEND_ERROR_RE.test(combinedText);
  if (isFrontendDom && !isBackend) {
    for (const fe of FRONTEND_ENTRYPOINTS) {
      if (!found.includes(fe)) found.push(fe);
    }
  } else if (isBackend) {
    for (const ep of BACKEND_ENTRYPOINTS) {
      if (!found.includes(ep)) found.push(ep);
    }
  }
  const added = [];
  for (const rel of found) {
    if (FORBIDDEN.some((re) => re.test(rel))) continue;
    if (existsFn && !existsFn(rel)) continue;
    if (!allowed.includes(rel)) { allowed.push(rel); added.push(rel); }
  }
  return { ...scope, allowedPaths: allowed, ...(added.length ? { expandedFromEvidence: added } : {}) };
}

function matchSimpleGlob(relPath, pattern) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const pat = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!pat) return false;
  if (pat === '**/*' || pat === '*') return true;
  if (pat === rel) return true;
  if (pat.endsWith('/**')) return rel.startsWith(pat.slice(0, -2));
  if (pat.endsWith('/*')) {
    const dir = pat.slice(0, -1);
    return rel.startsWith(dir) && !rel.slice(dir.length).includes('/');
  }
  if (!pat.includes('*')) return rel === pat;
  const rx = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$');
  return rx.test(rel);
}

export function isForbiddenWorkspacePath(relPath, forbiddenPaths = []) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel) return true;
  if (FORBIDDEN.some((re) => re.test(rel))) return true;
  const forbidden = Array.isArray(forbiddenPaths) ? forbiddenPaths.filter(Boolean) : [];
  return forbidden.some((pat) => {
    // Allow safe template env files (.env.example / .env.sample / .env.template) even if '.env*' is listed.
    if (String(pat).trim() === '.env*' && /(^|\/)\.env\.(?:example|sample|template)$/i.test(rel)) return false;
    return matchSimpleGlob(rel, pat);
  });
}

/**
 * Dynamic Workspace Permission Gate:
 * - Workspace-level permission allows editing any valid, non-forbidden file inside the project workspace.
 * - Task focus (`focusPaths` / `allowedPaths`) is advisory only and never triggers ALLOWED_SCOPE_VIOLATION.
 * - Strictly blocks `.git/`, `.env` secrets, `.ssh/`, `node_modules/`, keys/credentials, and outside-workspace paths.
 */
export function validateWorkspaceWriteAccess(proposedFiles = [], {
  workspaceRoot = null,
  focusPaths = [],
  allowedPaths = [],
  forbiddenPaths = [],
} = {}) {
  const rawList = (Array.isArray(proposedFiles) ? proposedFiles : [])
    .map((f) => String(typeof f === 'string' ? f : (f?.path || '')).trim())
    .filter(Boolean);

  const forbiddenHits = [];
  const outsideWorkspaceHits = [];
  const outsideFocusPaths = [];
  const allowedFiles = [];

  const focus = (Array.isArray(focusPaths) && focusPaths.length ? focusPaths : (Array.isArray(allowedPaths) ? allowedPaths : []))
    .filter(Boolean);
  const hasAdvisoryFocus = focus.length > 0 && !focus.some((pat) => pat === '**/*' || pat === '*');

  for (const raw of rawList) {
    if (isOutsideWorkspacePath(raw, workspaceRoot)) {
      outsideWorkspaceHits.push(raw);
      continue;
    }
    let rel = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (workspaceRoot && (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw))) {
      rel = path.relative(path.resolve(String(workspaceRoot)), path.resolve(raw)).replace(/\\/g, '/');
    }
    if (isForbiddenWorkspacePath(rel, forbiddenPaths)) {
      forbiddenHits.push(rel);
      continue;
    }
    allowedFiles.push(rel);
    if (hasAdvisoryFocus && !focus.some((pat) => matchSimpleGlob(rel, pat))) {
      outsideFocusPaths.push(rel);
    }
  }

  const ok = forbiddenHits.length === 0 && outsideWorkspaceHits.length === 0;
  return {
    ok,
    allowed: ok,
    allowedFiles,
    forbiddenHits,
    outsideWorkspaceHits,
    outsideFocusPaths,
    outOfScope: [],
    requiresApproval: outsideWorkspaceHits.length > 0,
    errorCode: outsideWorkspaceHits.length > 0
      ? 'OUTSIDE_WORKSPACE_APPROVAL_REQUIRED'
      : (forbiddenHits.length > 0 ? 'FORBIDDEN_SCOPE' : null),
  };
}

/**
 * Validate proposed patch file paths BEFORE writing to disk or workspace_sandbox.
 * Uses Dynamic Workspace Permissions: valid in-workspace files are allowed even outside initial focus.
 */
export function validatePatchWithinScope(proposedFiles = [], allowedPaths = [], forbiddenPaths = [], options = {}) {
  return validateWorkspaceWriteAccess(proposedFiles, {
    ...options,
    focusPaths: allowedPaths,
    forbiddenPaths,
  });
}
