/**
 * Task scheduler helpers (P5 foundation) — conflict graph & waves.
 * Does not execute tasks; pure planning utilities for the dispatcher.
 */

import { pathsOverlap } from './file-lease.js';

function depsOf(t, byId) {
  const raw = Array.isArray(t?.dependsOn)
    ? t.dependsOn
    : (Array.isArray(t?.depends_on) ? t.depends_on : []);
  return raw.map(String).filter((d) => byId.has(d));
}

const DEFAULT_HOTSPOTS = ['package.json', 'server.js', 'index.js', 'src/server.js'];

const LAYER_ORDER = Object.freeze({
  database: 0,
  data: 0,
  config: 0,
  schema: 0,
  backend: 1,
  api: 1,
  service: 2,
  lib: 2,
  shared: 2,
  ui: 3,
  frontend: 3,
  test: 4,
  docs: 5,
  other: 2,
});

function buildHotspots(projectModel) {
  const set = new Set(DEFAULT_HOTSPOTS.map(norm));
  if (projectModel && typeof projectModel === 'object') {
    for (const m of (projectModel.ecosystem?.manifests || [])) {
      if (m) set.add(norm(m));
    }
    for (const e of (projectModel.entrypoints || [])) {
      if (e) set.add(norm(e));
    }
  }
  return [...set].filter(Boolean);
}

function buildCouplingIndex(projectModel) {
  const adj = new Map();
  const tableWriters = new Map();
  if (!projectModel || typeof projectModel !== 'object') return { adj, tableWriters };

  const addLink = (a, b) => {
    const na = norm(a);
    const nb = norm(b);
    if (!na || !nb || na === nb) return;
    if (!adj.has(na)) adj.set(na, new Set());
    if (!adj.has(nb)) adj.set(nb, new Set());
    adj.get(na).add(nb);
    adj.get(nb).add(na);
  };

  const edges = Array.isArray(projectModel.importEdges)
    ? projectModel.importEdges
    : (Array.isArray(projectModel.connections?.importEdges) ? projectModel.connections.importEdges : []);
  for (const e of edges) {
    if (e?.from && e?.resolved) addLink(e.from, e.resolved);
  }
  const tplEdges = Array.isArray(projectModel.connections?.templateEdges) ? projectModel.connections.templateEdges : [];
  for (const e of tplEdges) {
    if (e?.from && e?.resolved) addLink(e.from, e.resolved);
  }
  if (Array.isArray(projectModel.connections)) {
    for (const c of projectModel.connections) {
      if (c?.frontendFile && c?.backendFile) addLink(c.frontendFile, c.backendFile);
    }
  }
  const dbList = Array.isArray(projectModel.knowledge?.dbTables)
    ? projectModel.knowledge.dbTables
    : (Array.isArray(projectModel.dbTables)
        ? projectModel.dbTables
        : Object.entries(projectModel.dbTables || {}).map(([name, info]) => ({ name, ...(info || {}) })));
  for (const info of dbList) {
    const tableName = info?.name;
    if (!tableName) continue;
    const writers = new Set([
      ...(Array.isArray(info?.writtenBy) ? info.writtenBy : []),
      ...(Array.isArray(info?.definedIn) ? info.definedIn : []),
    ].map(norm).filter(Boolean));
    if (writers.size > 1) {
      tableWriters.set(tableName, writers);
    }
  }
  return { adj, tableWriters };
}

function taskLayerRank(task, projectModel) {
  const layers = projectModel?.layers || {};
  const files = [...(task?.writes || []), ...(task?.reads || [])].map(norm).filter(Boolean);
  if (!files.length) return LAYER_ORDER.other;
  let best = LAYER_ORDER.docs;
  for (const f of files) {
    const layer = String(layers[f] || '').toLowerCase();
    const rank = layer && Object.hasOwn(LAYER_ORDER, layer) ? LAYER_ORDER[layer] : LAYER_ORDER.other;
    if (rank < best) best = rank;
  }
  return best;
}

/**
 * @param {Array<{ id: string, reads?: string[], writes?: string[], dependsOn?: string[], depends_on?: string[] }>} tasks
 * @param {{ maxParallel?: number, projectModel?: object|null }} [options]
 * @returns {{ waves: string[][], conflicts: Array<{a:string,b:string,files:string[],reason?:string}> }}
 */
export function planWaves(tasks = [], { maxParallel = 2, projectModel = null } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(list.map((t) => [t.id, t]));
  const conflicts = [];
  const hotspots = buildHotspots(projectModel);
  const { adj, tableWriters } = buildCouplingIndex(projectModel);

  function conflict(a, b) {
    const aw = [...new Set((a.writes || []).map(norm).filter(Boolean))];
    const ar = [...new Set([...(a.reads || []), ...(a.writes || [])].map(norm).filter(Boolean))];
    const bw = [...new Set((b.writes || []).map(norm).filter(Boolean))];
    const br = [...new Set([...(b.reads || []), ...(b.writes || [])].map(norm).filter(Boolean))];
    const files = [];
    let reason = null;

    for (const f of aw) {
      if (br.some((other) => pathsOverlap(f, other)) || bw.some((other) => pathsOverlap(f, other))) {
        files.push(f);
      }
    }
    for (const f of bw) {
      if (ar.some((other) => pathsOverlap(f, other))) {
        files.push(f);
      }
    }

    // Dynamic hotspots conflict only when at least one side WRITES to the hotspot (read-read is safe in parallel)
    for (const hot of hotspots) {
      const aWritesHot = aw.some((f) => pathsOverlap(f, hot));
      const bWritesHot = bw.some((f) => pathsOverlap(f, hot));
      const aTouchesHot = ar.some((f) => pathsOverlap(f, hot));
      const bTouchesHot = br.some((f) => pathsOverlap(f, hot));
      if ((aWritesHot && bTouchesHot) || (bWritesHot && aTouchesHot)) {
        if (!files.includes(hot)) files.push(hot);
        if (!reason) reason = 'hotspot';
      }
    }

    // Dependency-coupled writes (direct edge or shared DB table writer)
    if (aw.length && bw.length) {
      for (const fa of aw) {
        const neighbors = adj.get(fa);
        if (neighbors && bw.some((fb) => neighbors.has(fb))) {
          if (!files.includes(fa)) files.push(fa);
          reason = 'dependency_coupled';
        }
      }
      for (const [, writers] of tableWriters.entries()) {
        const aHit = aw.find((fa) => writers.has(fa));
        const bHit = bw.find((fb) => writers.has(fb));
        if (aHit && bHit) {
          if (!files.includes(aHit)) files.push(aHit);
          if (!files.includes(bHit)) files.push(bHit);
          reason = 'dependency_coupled';
        }
      }
    }

    return { files: [...new Set(files)], reason };
  }

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const res = conflict(list[i], list[j]);
      if (res.files.length) {
        conflicts.push({
          a: list[i].id,
          b: list[j].id,
          files: res.files,
          ...(res.reason ? { reason: res.reason } : {}),
        });
      }
    }
  }

  const conflictPair = new Set(conflicts.flatMap((c) => [`${c.a}|${c.b}`, `${c.b}|${c.a}`]));
  const layerCache = new Map(list.map((t) => [t.id, taskLayerRank(t, projectModel)]));
  const done = new Set();
  const waves = [];
  const pending = list.map((t) => t.id);

  while (pending.length) {
    const wave = [];
    // Order ready candidates by layer rank (data/config -> backend/api -> service -> ui -> test/docs)
    const ordered = [...pending].sort((ia, ib) => (layerCache.get(ia) ?? 2) - (layerCache.get(ib) ?? 2));
    for (const id of ordered) {
      const t = byId.get(id);
      if (!t) continue;
      const deps = depsOf(t, byId);
      if (deps.some((d) => !done.has(d))) continue;
      if (wave.some((w) => conflictPair.has(`${w}|${id}`))) continue;
      if (wave.length >= maxParallel) break;
      wave.push(id);
    }
    if (!wave.length) {
      // Deadlock fallback: pick one ready task even if conflict (serialize)
      const id = ordered.find((pid) => {
        const t = byId.get(pid);
        const deps = depsOf(t, byId);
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

const DEP_MANIFEST_RE = /package\.json|pyproject\.toml|requirements\.txt|Pipfile|Cargo\.toml|go\.mod|composer\.json|Gemfile/i;

/**
 * Infer reads/writes from a task spec heuristically when not declared.
 */
export function inferReadsWrites(task = {}, { projectModel = null } = {}) {
  const writes = new Set();
  const reads = new Set();
  const targets = task.targets || task.spec?.targets || task.spec?.files || [];
  for (const t of targets) {
    if (typeof t === 'string') writes.add(norm(t));
    else if (t?.path) writes.add(norm(t.path));
  }
  if (task.spec?.kind === 'verify' || task.spec?.kind === 'test') {
    for (const w of writes) reads.add(w);
    writes.clear();
  }
  // Treat discovered ecosystem manifests as potential touch for dependency-install tasks
  const title = String(task.title || task.spec?.title || '').toLowerCase();
  if (/depend|install|package|npm|yarn|pnpm|bun|pip|poetry|cargo|go mod|composer|bundle/.test(title)) {
    const discovered = (projectModel?.ecosystem?.manifests || [])
      .map(norm)
      .filter((m) => DEP_MANIFEST_RE.test(m));
    const manifests = discovered.length ? discovered : ['package.json'];
    for (const m of manifests) {
      writes.add(m);
      reads.add(m);
    }
  }
  return { reads: [...reads], writes: [...writes] };
}

export default { planWaves, inferReadsWrites };
