/**
 * File lease manager (P5) — exclusive write locks with TTL + heartbeat.
 * In-process only (single Node worker); safe with sequential or limited parallel tasks.
 */
const leases = new Map(); // `${namespace}::${path}` -> { owner, path, namespace, expires, heartbeat }

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function keyOf(ns, p) {
  return `${ns || 'default'}::${norm(p)}`;
}

function isGlob(p) {
  return /[*?]/.test(p);
}

function matchGlob(rel, pat) {
  if (pat === '**/*' || pat === '**' || pat === '*') return true;
  if (pat === rel) return true;
  if (pat.endsWith('/**')) {
    const prefix = pat.slice(0, -3);
    return rel === prefix || rel.startsWith(`${prefix}/`);
  }
  if (pat.endsWith('/*')) {
    const prefix = pat.slice(0, -2);
    if (!rel.startsWith(`${prefix}/`)) return false;
    return !rel.slice(prefix.length + 1).includes('/');
  }
  const rx = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.')}$`);
  return rx.test(rel);
}

/**
 * True if two normalized workspace paths or glob patterns can overlap on the same file.
 */
export function pathsOverlap(rawA, rawB) {
  const a = norm(rawA);
  const b = norm(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  const ga = isGlob(a);
  const gb = isGlob(b);
  if (!ga && !gb) return a === b;
  if (ga && !gb) return matchGlob(b, a);
  if (!ga && gb) return matchGlob(a, b);
  // Both are globs: compare static directory prefixes
  const prefA = a.split(/[*?]/)[0].replace(/\/+$/, '');
  const prefB = b.split(/[*?]/)[0].replace(/\/+$/, '');
  if (!prefA || !prefB) return true;
  if (prefA === prefB) return true;
  if (a.includes('**') && prefB.startsWith(`${prefA}/`)) return true;
  if (b.includes('**') && prefA.startsWith(`${prefB}/`)) return true;
  return false;
}

export function acquireLeases(owner, paths = [], { ttlMs = 120_000, namespace = 'default' } = {}) {
  const now = Date.now();
  const ns = String(namespace || 'default');
  const wanted = [...new Set((paths || []).map(norm).filter(Boolean))];
  const blocked = [];
  for (const [k, cur] of leases.entries()) {
    if (cur.expires <= now) {
      leases.delete(k);
      continue;
    }
    if ((cur.namespace || 'default') !== ns || cur.owner === owner) continue;
    for (const p of wanted) {
      if (pathsOverlap(p, cur.path)) {
        blocked.push({ path: p, heldPath: cur.path, owner: cur.owner, expires: cur.expires });
      }
    }
  }
  if (blocked.length) {
    return { ok: false, blocked, acquired: [] };
  }
  const acquired = [];
  for (const p of wanted) {
    leases.set(keyOf(ns, p), { owner, path: p, namespace: ns, expires: now + ttlMs, heartbeat: now });
    acquired.push(p);
  }
  return { ok: true, acquired, blocked: [] };
}

export function heartbeatLeases(owner, paths = [], { ttlMs = 120_000, namespace = 'default' } = {}) {
  const now = Date.now();
  const ns = String(namespace || 'default');
  for (const p of (paths || []).map(norm)) {
    const cur = leases.get(keyOf(ns, p));
    if (cur && cur.owner === owner) {
      cur.heartbeat = now;
      cur.expires = now + ttlMs;
    }
  }
}

export function releaseLeases(owner, paths = null, { namespace = null } = {}) {
  const now = Date.now();
  if (paths == null) {
    for (const [k, cur] of [...leases.entries()]) {
      const sameNs = namespace == null || (cur.namespace || 'default') === String(namespace);
      if ((sameNs && cur.owner === owner) || cur.expires <= now) leases.delete(k);
    }
    return;
  }
  const ns = String(namespace || 'default');
  for (const p of paths.map(norm)) {
    const cur = leases.get(keyOf(ns, p));
    if (cur && cur.owner === owner) leases.delete(keyOf(ns, p));
  }
}

export function heldBy(path, { namespace = 'default' } = {}) {
  const now = Date.now();
  const ns = String(namespace || 'default');
  const target = norm(path);
  const direct = leases.get(keyOf(ns, target));
  if (direct && direct.expires > now) return direct.owner;
  for (const cur of leases.values()) {
    if (cur.expires <= now) continue;
    if ((cur.namespace || 'default') !== ns) continue;
    if (pathsOverlap(target, cur.path)) return cur.owner;
  }
  return null;
}

/** Three-way merge for text files: baseline + ours + theirs. */
export function merge3Way(baseline, ours, theirs) {
  if (ours === theirs) return { ok: true, content: ours, conflict: false };
  if (ours === baseline) return { ok: true, content: theirs, conflict: false };
  if (theirs === baseline) return { ok: true, content: ours, conflict: false };
  // Line-level merge
  const b = String(baseline || '').split('\n');
  const o = String(ours || '').split('\n');
  const t = String(theirs || '').split('\n');
  // If only one side changed relative to baseline regions, prefer simple strategy
  if (o.length === t.length && o.length === b.length) {
    const out = [];
    let conflict = false;
    for (let i = 0; i < b.length; i++) {
      if (o[i] === t[i]) out.push(o[i]);
      else if (o[i] === b[i]) out.push(t[i]);
      else if (t[i] === b[i]) out.push(o[i]);
      else {
        out.push(`<<<<<<< ours\n${o[i]}\n=======\n${t[i]}\n>>>>>>> theirs`);
        conflict = true;
      }
    }
    return { ok: !conflict, content: out.join('\n'), conflict };
  }
  // Fallback: conflict — caller should re-run loser task
  return {
    ok: false,
    content: ours,
    conflict: true,
    reason: 'structural_divergence',
  };
}

export function resetAllLeases() {
  leases.clear();
}

export default {
  pathsOverlap,
  acquireLeases,
  heartbeatLeases,
  releaseLeases,
  heldBy,
  merge3Way,
  resetAllLeases,
};
