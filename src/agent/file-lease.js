/**
 * File lease manager (P5) — exclusive write locks with TTL + heartbeat.
 * In-process only (single Node worker); safe with sequential or limited parallel tasks.
 */
const leases = new Map(); // path -> { owner, expires, heartbeat }

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

export function acquireLeases(owner, paths = [], { ttlMs = 120_000 } = {}) {
  const now = Date.now();
  const wanted = [...new Set((paths || []).map(norm).filter(Boolean))];
  const blocked = [];
  for (const p of wanted) {
    const cur = leases.get(p);
    if (cur && cur.owner !== owner && cur.expires > now) {
      blocked.push({ path: p, owner: cur.owner, expires: cur.expires });
    }
  }
  if (blocked.length) {
    return { ok: false, blocked, acquired: [] };
  }
  const acquired = [];
  for (const p of wanted) {
    leases.set(p, { owner, expires: now + ttlMs, heartbeat: now });
    acquired.push(p);
  }
  return { ok: true, acquired, blocked: [] };
}

export function heartbeatLeases(owner, paths = [], { ttlMs = 120_000 } = {}) {
  const now = Date.now();
  for (const p of (paths || []).map(norm)) {
    const cur = leases.get(p);
    if (cur && cur.owner === owner) {
      cur.heartbeat = now;
      cur.expires = now + ttlMs;
    }
  }
}

export function releaseLeases(owner, paths = null) {
  const now = Date.now();
  if (paths == null) {
    for (const [p, cur] of [...leases.entries()]) {
      if (cur.owner === owner || cur.expires <= now) leases.delete(p);
    }
    return;
  }
  for (const p of paths.map(norm)) {
    const cur = leases.get(p);
    if (cur && cur.owner === owner) leases.delete(p);
  }
}

export function heldBy(path) {
  const cur = leases.get(norm(path));
  if (!cur || cur.expires <= Date.now()) return null;
  return cur.owner;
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
  acquireLeases,
  heartbeatLeases,
  releaseLeases,
  heldBy,
  merge3Way,
  resetAllLeases,
};
