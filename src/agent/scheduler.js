/**
 * Task scheduler helpers (P5 foundation) — conflict graph & waves.
 * Does not execute tasks; pure planning utilities for the dispatcher.
 */

/**
 * @param {Array<{ id: string, reads?: string[], writes?: string[], dependsOn?: string[] }>} tasks
 * @returns {{ waves: string[][], conflicts: Array<{a:string,b:string,files:string[]}> }}
 */
export function planWaves(tasks = [], { maxParallel = 2 } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(list.map((t) => [t.id, t]));
  const conflicts = [];

  function conflict(a, b) {
    const aw = new Set((a.writes || []).map(norm));
    const ar = new Set([...(a.reads || []), ...(a.writes || [])].map(norm));
    const bw = new Set((b.writes || []).map(norm));
    const br = new Set([...(b.reads || []), ...(b.writes || [])].map(norm));
    const files = [];
    for (const f of aw) if (br.has(f) || bw.has(f)) files.push(f);
    for (const f of bw) if (ar.has(f)) files.push(f);
    // Shared config hotspots always conflict
    for (const hot of ['package.json', 'server.js', 'index.js', 'src/server.js']) {
      if ((aw.has(hot) || ar.has(hot)) && (bw.has(hot) || br.has(hot))) {
        if (!files.includes(hot)) files.push(hot);
      }
    }
    return [...new Set(files)];
  }

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const files = conflict(list[i], list[j]);
      if (files.length) conflicts.push({ a: list[i].id, b: list[j].id, files });
    }
  }

  const conflictPair = new Set(conflicts.flatMap((c) => [`${c.a}|${c.b}`, `${c.b}|${c.a}`]));
  const done = new Set();
  const waves = [];
  const pending = list.map((t) => t.id);

  while (pending.length) {
    const wave = [];
    const blocked = new Set();
    for (const id of [...pending]) {
      const t = byId.get(id);
      if (!t) continue;
      const deps = (t.dependsOn || []).filter((d) => byId.has(d));
      if (deps.some((d) => !done.has(d))) continue;
      if (wave.some((w) => conflictPair.has(`${w}|${id}`))) {
        blocked.add(id);
        continue;
      }
      if (wave.length >= maxParallel) break;
      wave.push(id);
    }
    if (!wave.length) {
      // Deadlock fallback: pick one ready task even if conflict (serialize)
      const id = pending.find((pid) => {
        const t = byId.get(pid);
        const deps = (t?.dependsOn || []).filter((d) => byId.has(d));
        return deps.every((d) => done.has(d));
      }) || pending[0];
      wave.push(id);
    }
    for (const id of wave) {
      done.add(id);
      const idx = pending.indexOf(id);
      if (idx >= 0) pending.splice(idx, 1);
    }
    waves.push(wave);
  }

  return { waves, conflicts };
}

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Infer reads/writes from a task spec heuristically when not declared.
 */
export function inferReadsWrites(task = {}) {
  const writes = new Set();
  const reads = new Set();
  const targets = task.targets || task.spec?.targets || task.spec?.files || [];
  for (const t of targets) {
    if (typeof t === 'string') writes.add(norm(t));
    else if (t?.path) writes.add(norm(t.path));
  }
  if (task.spec?.kind === 'verify' || task.spec?.kind === 'test') {
    // verify tasks typically read more than write
    for (const w of writes) reads.add(w);
    writes.clear();
  }
  // Always treat package.json as potential touch for install-ish tasks
  const title = String(task.title || task.spec?.title || '').toLowerCase();
  if (/depend|install|package|npm/.test(title)) {
    writes.add('package.json');
    reads.add('package.json');
  }
  return { reads: [...reads], writes: [...writes] };
}

export default { planWaves, inferReadsWrites };
