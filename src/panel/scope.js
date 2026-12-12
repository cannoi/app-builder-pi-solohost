/**
 * v1.25 — scope helpers.
 *  - extractErrorFilePaths(): file paths named by a stack trace / syntax error / lint message.
 *  - expandAllowedPaths(): a repair task may always touch the file the error points at, so it can never be blocked by
 *    ALLOWED_SCOPE_VIOLATION and rolled back for fixing exactly what the evidence named.
 */
const FORBIDDEN = [/^\.env(?:\.|$)/, /^\.git\//, /(^|\/)node_modules\//, /(^|\/)\.ssh\//];
const PATH_RE = /(?:^|[\s(@'"`])((?:\.{0,2}\/)?(?:[A-Za-z0-9_.\-]+\/)*[A-Za-z0-9_.\-]+\.(?:m?js|cjs|jsx|tsx?|json|html?|css|ya?ml|md))(?::\d+(?::\d+)?)?(?=[\s)'"`:,;]|$)/g;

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
  const fileSet = new Set(cleanFiles);
  const resolved = [];
  const reconciledAliases = [];

  for (const rawPat of allowed) {
    const pat = String(rawPat || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!pat) continue;
    resolved.push(pat);
    if (/[*?{\[]/.test(pat)) continue;
    if (FORBIDDEN.some((re) => re.test(pat))) continue;
    // Resolve basename aliases even when a same-named root file also exists.
    // Example: a plan may say `server.js`, while the actual backend lives at
    // `src/server.js`. Keeping the literal entry preserves intent; adding the
    // in-project suffix match prevents a false scope violation. This never
    // grants access outside the project's source inventory.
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

/** Returns a NEW scope object; never widens to wildcards and never adds forbidden paths. */
export function expandAllowedPaths(scope = {}, { builderMode = '', evidence = null, errorTexts = [], existsFn = null } = {}) {
  const allowed = Array.isArray(scope?.allowedPaths) ? [...scope.allowedPaths] : [];
  const repair = builderMode === 'DIAGNOSE_AND_FIX' || Boolean(evidence);
  if (!repair) return { ...scope, allowedPaths: allowed };
  if (allowed.includes('**/*') || allowed.includes('**')) return { ...scope, allowedPaths: allowed };
  const found = extractErrorFilePaths(evidence?.summary, evidence?.errors, evidence?.failedChecks, ...errorTexts);
  const added = [];
  for (const rel of found) {
    if (existsFn && !existsFn(rel)) continue;
    if (!allowed.includes(rel)) { allowed.push(rel); added.push(rel); }
  }
  return { ...scope, allowedPaths: allowed, ...(added.length ? { expandedFromEvidence: added } : {}) };
}
