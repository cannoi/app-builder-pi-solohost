/**
 * Unified Read-Only Evidence Inspector (v1.50.0).
 *
 * Serves BOTH:
 *   1. New App creation: bounded read-only tool-calling over the selected template source directory
 *      (`list_template_files`, `read_template_file`, `search_template_text`) with mandatory snapshot
 *      fallback for weak/non-tool-calling models.
 *   2. Existing App upgrade/fix & Stall Recovery: bounded read-only tool-calling over the live project
 *      workspace combined with failure evidence and critical project memory so plans and repairs never
 *      run blind or repeat failed strategies.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extractJson } from '../utils/validate.js';
import { fenceUntrusted } from './prompts.js';
import { redactText, capText } from './redact.js';

export const MAX_INSPECT_TOOL_CALLS = 24;
export const MAX_INSPECT_FILES = 1200;
export const MAX_READ_LINES = 350;
export const MAX_SNAPSHOT_CHARS = 36000;

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.cache', '__pycache__']);
const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\..*)?|id_rsa.*|secrets?\..*|credentials?\..*|.*\.(?:pem|key|p12|pfx))$/i;
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|otf|mp3|mp4|webm|wav|zip|tar|gz|pdf|sqlite3?|db)$/i;
const PRIORITY_FILES_RE = /^(?:package\.json|server\.js|index\.js|app\.js|src\/(?:server|index|app)\.(?:js|mjs|ts)|public\/index\.html|public\/(?:app|main|script)\.js|public\/styles?\.css|index\.html)$/i;

export const TEMPLATE_INSPECT_TOOL_SCHEMAS = Object.freeze([
  {
    name: 'list_template_files',
    description: 'List readable source files inside the selected starter template (read-only).',
    parameters: { type: 'object', properties: { limit: { type: 'number' } } },
  },
  {
    name: 'read_template_file',
    description: 'Read a line range from a file inside the selected starter template (read-only).',
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
      },
    },
  },
  {
    name: 'search_template_text',
    description: 'Search text across readable files in the selected starter template (read-only).',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
]);

export function safeResolveInside(rootDir, relPath = '') {
  const root = path.resolve(String(rootDir || ''));
  const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleanRel || cleanRel.includes('\0') || cleanRel.split('/').includes('..')) {
    throw Object.assign(new Error('Invalid relative path (path traversal blocked).'), { code: 'PATH_TRAVERSAL' });
  }
  if (SECRET_FILE_RE.test(cleanRel)) {
    throw Object.assign(new Error('Access to secret/environment file is blocked.'), { code: 'SECRET_FILE_BLOCKED' });
  }
  const abs = path.resolve(root, cleanRel);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw Object.assign(new Error('Path escapes template root directory.'), { code: 'PATH_TRAVERSAL' });
  }
  return { abs, rel: cleanRel };
}

async function listReadableFiles(rootDir, limit = MAX_INSPECT_FILES) {
  const root = path.resolve(String(rootDir || ''));
  const out = [];
  async function walk(dir) {
    if (out.length >= limit) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= limit) return;
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        await walk(path.join(dir, ent.name));
        continue;
      }
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (SECRET_FILE_RE.test(rel) || BINARY_EXT_RE.test(rel)) continue;
      out.push(rel);
    }
  }
  await walk(root);
  return out;
}

async function readSafeRange(rootDir, relPath, startLine = 1, endLine = 120) {
  const { abs, rel } = safeResolveInside(rootDir, relPath);
  if (BINARY_EXT_RE.test(rel)) {
    throw Object.assign(new Error('Binary files are skipped during inspection.'), { code: 'BINARY_FILE' });
  }
  const raw = await fs.readFile(abs, 'utf8');
  const lines = raw.split(/\r?\n/);
  const s = Math.max(1, Number(startLine) || 1);
  const e = Math.min(lines.length, Math.max(s, Math.min(s + MAX_READ_LINES - 1, Number(endLine) || (s + 119))));
  const slice = lines.slice(s - 1, e).map((l, i) => `${s + i}: ${l}`).join('\n');
  return {
    path: rel,
    totalLines: lines.length,
    startLine: s,
    endLine: e,
    truncated: e < lines.length,
    content: redactText(capText(slice, 5000).text),
  };
}

async function searchSafeText(rootDir, query, limit = 16) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return { query: '', hits: [] };
  const files = await listReadableFiles(rootDir, MAX_INSPECT_FILES);
  const hits = [];
  const cap = Math.min(24, Math.max(1, Number(limit) || 16));
  for (const rel of files) {
    if (hits.length >= cap) break;
    try {
      const { abs } = safeResolveInside(rootDir, rel);
      const content = await fs.readFile(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (hits.length >= cap) break;
        if (lines[i].toLowerCase().includes(q)) {
          hits.push({ path: rel, line: i + 1, excerpt: redactText(lines[i].trim().slice(0, 180)) });
        }
      }
    } catch { /* skip unreadable */ }
  }
  return { query: q, hits };
}

function extractStaticSignals(fileSnippets = []) {
  const routes = new Set();
  const routeSignatures = new Set();
  const entities = new Set();
  const dbTables = new Set();
  const uiSections = new Set();
  const domIds = new Set();
  for (const f of fileSnippets) {
    const text = String(f?.content || '');
    for (const m of text.matchAll(/\b(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/gi)) {
      const sig = `${m[1].toUpperCase()} ${m[2]}`;
      routes.add(sig);
      routeSignatures.add(sig);
    }
    for (const m of text.matchAll(/(?:pathname|url|path)\s*(?:===|==|\.startsWith\()\s*['"`](\/[a-zA-Z0-9_\/{}:-]+)['"`]/g)) {
      routeSignatures.add(`ANY ${m[1]}`);
    }
    for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi)) {
      entities.add(m[1]);
      dbTables.add(m[1]);
    }
    for (const m of text.matchAll(/<(?:header|nav|main|section|form|dialog|aside|footer)[^>]*id=['"]([^'"]+)['"]/gi)) {
      uiSections.add(`#${m[1]}`);
    }
    for (const m of text.matchAll(/\bid=['"]([a-zA-Z_][a-zA-Z0-9_-]*)['"]/g)) {
      domIds.add(`#${m[1]}`);
    }
  }
  return {
    routes: [...routes].slice(0, 20),
    routeSignatures: [...routeSignatures].slice(0, 24),
    entities: [...entities].slice(0, 16),
    dbTables: [...dbTables].slice(0, 16),
    uiSections: [...uiSections].slice(0, 16),
    domIds: [...domIds].slice(0, 24),
  };
}

export async function runTemplateTool(rootDir, toolName, args = {}) {
  const name = String(toolName || '').trim();
  if (name === 'list_template_files') {
    const files = await listReadableFiles(rootDir, Math.min(MAX_INSPECT_FILES, Math.max(10, Number(args?.limit) || 400)));
    return { ok: true, files, total: files.length };
  }
  if (name === 'read_template_file') {
    const data = await readSafeRange(rootDir, args?.path, args?.startLine, args?.endLine);
    return { ok: true, ...data };
  }
  if (name === 'search_template_text') {
    const data = await searchSafeText(rootDir, args?.query, args?.limit);
    return { ok: true, ...data };
  }
  throw Object.assign(new Error(`Disallowed template inspection tool: ${name}`), { code: 'TOOL_NOT_ALLOWED' });
}

export async function buildTemplateSnapshot(templateDir, { maxChars = MAX_SNAPSHOT_CHARS } = {}) {
  const knownFiles = await listReadableFiles(templateDir, MAX_INSPECT_FILES);
  const picked = [
    ...knownFiles.filter((f) => PRIORITY_FILES_RE.test(f)),
    ...knownFiles.filter((f) => !PRIORITY_FILES_RE.test(f) && /\.(?:js|mjs|html|css|json)$/i.test(f)),
  ];
  const uniquePicked = [...new Set(picked)].slice(0, 32);
  const hashTargets = [...new Set(picked)].slice(0, 48);
  const fileHashes = {};
  for (const rel of hashTargets) {
    try {
      const { abs } = safeResolveInside(templateDir, rel);
      const raw = await fs.readFile(abs, 'utf8');
      fileHashes[rel] = createHash('sha256').update(raw).digest('hex').slice(0, 16);
    } catch { /* skip unreadable */ }
  }
  const snippets = [];
  let used = 0;
  for (const rel of uniquePicked) {
    if (used >= maxChars) break;
    try {
      const read = await readSafeRange(templateDir, rel, 1, 140);
      const room = Math.max(300, maxChars - used);
      const capped = capText(read.content, Math.min(3200, room));
      snippets.push({ path: rel, totalLines: read.totalLines, truncated: read.truncated || capped.truncated, content: capped.text });
      used += capped.text.length + 40;
    } catch { /* skip */ }
  }
  const signals = extractStaticSignals(snippets);
  const text = [
    `TEMPLATE FILES (${knownFiles.length}): ${knownFiles.slice(0, 60).join(', ')}`,
    signals.routes.length ? `ROUTES: ${signals.routes.join(', ')}` : '',
    signals.entities.length ? `ENTITIES: ${signals.entities.join(', ')}` : '',
    signals.uiSections.length ? `UI SECTIONS: ${signals.uiSections.join(', ')}` : '',
    snippets.length ? `SOURCE EXCERPTS:\n${snippets.map((s) => `--- ${s.path} (${s.totalLines}L) ---\n${s.content}`).join('\n\n')}` : '',
  ].filter(Boolean).join('\n\n');
  return {
    knownFiles,
    snippets,
    fileHashes,
    ...signals,
    snapshotText: redactText(capText(text, maxChars).text),
    snapshotChars: Math.min(text.length, maxChars),
  };
}

/**
 * Inspect selected template source using bounded read-only AI tool-calling.
 * Always falls back safely to deterministic source snapshot when AI is absent or lacks tool-calling.
 */
export async function inspectTemplateForPlanning({
  templateDir = '',
  templateId = null,
  idea = '',
  aiCall = null,
  language = 'Vietnamese',
  maxToolCalls = MAX_INSPECT_TOOL_CALLS,
  timeoutMs = 90000,
} = {}) {
  if (!templateDir || !templateId) {
    return {
      templateId: null,
      knownFiles: [],
      routes: [],
      routeSignatures: [],
      entities: [],
      dbTables: [],
      uiSections: [],
      domIds: [],
      fileHashes: {},
      summary: '',
      keepModifyAdd: { keep: [], modify: [], add: [] },
      mode: 'minimal-shell',
      toolTrace: [],
      snapshotText: '',
    };
  }

  const snapshot = await buildTemplateSnapshot(templateDir);
  const toolTrace = [];
  const cap = Math.max(1, Math.min(MAX_INSPECT_TOOL_CALLS, Number(maxToolCalls) || MAX_INSPECT_TOOL_CALLS));

  if (typeof aiCall !== 'function' || snapshot.knownFiles.length === 0) {
    return {
      templateId,
      knownFiles: snapshot.knownFiles,
      routes: snapshot.routes,
      routeSignatures: snapshot.routeSignatures,
      entities: snapshot.entities,
      dbTables: snapshot.dbTables,
      uiSections: snapshot.uiSections,
      domIds: snapshot.domIds,
      fileHashes: snapshot.fileHashes,
      summary: `Template "${templateId}" snapshot (${snapshot.knownFiles.length} files, ${snapshot.routes.length} routes, ${snapshot.entities.length} entities).`,
      keepModifyAdd: { keep: snapshot.knownFiles.slice(0, 6), modify: [], add: [] },
      mode: 'snapshot-fallback',
      toolTrace,
      snapshotText: snapshot.snapshotText,
    };
  }

  const startedAt = Date.now();
  let steps = 0;
  let prompt = [
    `Inspect starter template "${templateId}" (READ-ONLY) and map it to the user's new app idea before planning.`,
    `User idea: ${String(idea || '').slice(0, 800)}`,
    `Template file inventory (${snapshot.knownFiles.length}): ${snapshot.knownFiles.slice(0, 160).join(', ')}`,
    `Detected routes: ${snapshot.routes.join(', ') || '(none)'}`,
    `Detected entities: ${snapshot.entities.join(', ') || '(none)'}`,
    `You may call read-only tools (list_template_files, read_template_file, search_template_text) up to ${cap} times total.`,
    `When ready, reply ONLY with JSON: {"summary":"...","routes":["..."],"entities":["..."],"uiSections":["..."],"keep":["file paths to keep"],"modify":["file paths to modify"],"add":["new file paths to create"]}`,
    `Write "summary" in language: ${language}.`,
  ].join('\n');

  try {
    let finalJson = null;
    while (steps <= cap && (Date.now() - startedAt) < timeoutMs) {
      const out = await aiCall({
        task: 'PANEL_PLANNING',
        system: 'You are a read-only template source inspector. Never fabricate file paths outside the template inventory unless listed in "add". Output concise JSON when done.',
        prompt,
        json: false,
        tools: steps < cap ? TEMPLATE_INSPECT_TOOL_SCHEMAS : null,
      });
      const text = String(out?.text || out?.reply || out?.content || '').trim();
      const nativeCalls = Array.isArray(out?.toolCalls) && out.toolCalls.length ? out.toolCalls : null;
      const parsed = out?.json || (text ? extractJson(text) : null);
      const jsonCalls = !nativeCalls && Array.isArray(parsed?.toolCalls) ? parsed.toolCalls : null;
      const calls = nativeCalls || jsonCalls;

      if (calls && calls.length && steps < cap) {
        const results = [];
        for (const call of calls.slice(0, cap - steps)) {
          steps += 1;
          const tName = String(call?.name || '').trim();
          const tArgs = call?.args && typeof call.args === 'object' ? call.args : {};
          try {
            const data = await runTemplateTool(templateDir, tName, tArgs);
            toolTrace.push({ tool: tName, ok: true, path: tArgs.path || undefined });
            results.push({ tool: tName, ok: true, data });
          } catch (err) {
            toolTrace.push({ tool: tName, ok: false, error: err?.message || 'tool_error' });
            results.push({ tool: tName, ok: false, error: err?.message || 'tool_error' });
          }
        }
        prompt += `\n\nTOOL RESULTS:\n${fenceUntrusted('template_tools', JSON.stringify(results), 9000)}\nNow return the final JSON summary grounded in these real template files (or call another read-only tool if essential).`;
        continue;
      }

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        finalJson = parsed;
      }
      break;
    }

    if (finalJson) {
      const validSet = new Set(snapshot.knownFiles);
      const filterKnown = (arr) => (Array.isArray(arr) ? [...new Set(arr.map(String).filter((p) => validSet.has(p)))] : []);
      const resolvedRoutes = Array.isArray(finalJson.routes) && finalJson.routes.length ? finalJson.routes.slice(0, 20) : snapshot.routes;
      const resolvedEntities = Array.isArray(finalJson.entities) && finalJson.entities.length ? finalJson.entities.slice(0, 16) : snapshot.entities;
      return {
        templateId,
        knownFiles: snapshot.knownFiles,
        routes: resolvedRoutes,
        routeSignatures: [...new Set([...(snapshot.routeSignatures || []), ...resolvedRoutes])].slice(0, 24),
        entities: resolvedEntities,
        dbTables: [...new Set([...(snapshot.dbTables || []), ...resolvedEntities])].slice(0, 16),
        uiSections: Array.isArray(finalJson.uiSections) && finalJson.uiSections.length ? finalJson.uiSections.slice(0, 16) : snapshot.uiSections,
        domIds: snapshot.domIds || [],
        fileHashes: snapshot.fileHashes || {},
        summary: redactText(String(finalJson.summary || '').slice(0, 800)),
        keepModifyAdd: {
          keep: filterKnown(finalJson.keep).slice(0, 12),
          modify: filterKnown(finalJson.modify).slice(0, 12),
          add: Array.isArray(finalJson.add) ? [...new Set(finalJson.add.map(String).filter((p) => p && !p.includes('..')))].slice(0, 8) : [],
        },
        mode: toolTrace.some((t) => t.ok) ? 'tool-calling' : 'snapshot-fallback',
        toolTrace,
        snapshotText: snapshot.snapshotText,
      };
    }
  } catch { /* fallback below */ }

  return {
    templateId,
    knownFiles: snapshot.knownFiles,
    routes: snapshot.routes,
    routeSignatures: snapshot.routeSignatures,
    entities: snapshot.entities,
    dbTables: snapshot.dbTables,
    uiSections: snapshot.uiSections,
    domIds: snapshot.domIds,
    fileHashes: snapshot.fileHashes,
    summary: `Template "${templateId}" snapshot (${snapshot.knownFiles.length} files, ${snapshot.routes.length} routes, ${snapshot.entities.length} entities).`,
    keepModifyAdd: { keep: snapshot.knownFiles.slice(0, 6), modify: [], add: [] },
    mode: 'snapshot-fallback',
    toolTrace,
    snapshotText: snapshot.snapshotText,
  };
}

/**
 * Format a compact, evidence-grounded Stall Recovery Pack combining:
 *   - targeted read-only inspection findings
 *   - explicit failure evidence (last errors, acceptance gaps, repeated fingerprint)
 *   - critical project memory (requirements, decisions, known issues, rejected approaches)
 */
export function buildStallRecoveryPack({
  failedTask = null,
  result = null,
  evaluation = null,
  projectMemory = null,
  toolFindings = [],
  failureFingerprint = '',
  attempt = 1,
} = {}) {
  const errors = Array.isArray(result?.errors) ? result.errors.map(String).slice(0, 8) : [];
  const mem = projectMemory && typeof projectMemory === 'object' ? {
    requirements: (projectMemory.requirements || []).slice(-8),
    decisions: (projectMemory.decisions || []).slice(-8),
    knownIssues: (projectMemory.knownIssues || []).slice(-6),
    rejectedApproaches: (projectMemory.rejectedApproaches || []).slice(-6),
  } : null;
  const findings = (Array.isArray(toolFindings) ? toolFindings : []).slice(0, 8).map((f) => ({
    tool: f.tool || 'inspect',
    path: f.path || null,
    excerpt: redactText(String(f.excerpt || f.summary || '').slice(0, 500)),
  }));
  const directive = [
    `STALL RECOVERY (attempt ${attempt}, fingerprint=${failureFingerprint || 'unknown'}):`,
    'Previous strategy made NO verified progress. You MUST choose a DIFFERENT root-cause edit.',
    errors.length ? `Concrete errors: ${errors.join(' | ').slice(0, 900)}` : '',
    evaluation?.reason ? `Evaluator reason: ${String(evaluation.reason).slice(0, 400)}` : '',
    mem?.rejectedApproaches?.length ? `DO NOT REPEAT rejected approaches: ${mem.rejectedApproaches.map((r) => typeof r === 'string' ? r : (r?.summary || r?.approach || JSON.stringify(r))).slice(0, 5).join('; ')}` : '',
    mem?.decisions?.length ? `Preserve critical decisions: ${mem.decisions.map((d) => typeof d === 'string' ? d : (d?.summary || JSON.stringify(d))).slice(0, 5).join('; ')}` : '',
    findings.length ? `Fresh read-only tool findings: ${findings.map((f) => `${f.path || f.tool}: ${f.excerpt}`).join(' || ').slice(0, 1200)}` : '',
  ].filter(Boolean).join('\n');

  return {
    at: new Date().toISOString(),
    taskId: failedTask?.id || null,
    attempt,
    failureFingerprint: failureFingerprint || null,
    errors,
    memorySnapshot: mem,
    toolFindings: findings,
    directive: redactText(capText(directive, 3600).text),
  };
}
