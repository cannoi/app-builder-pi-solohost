/**
 * Sandboxed Dynamic Tooling & Workspace Visibility for the App Builder Agent (v1.42.7).
 *
 * Gives the Agent:
 *   1. get_workspace_status  — live inventory, modified files, scripts, /health check, custom tools
 *   2. batch_write_files     — write up to 8 files in one turn (slashes round-trips & token waste)
 *   3. create_sandbox_tool   — author reusable Node.js ESM helper tools stored in <projectDir>/.agent-tools/
 *   4. list_sandbox_tools    — inspect custom tools already created for this project
 *   5. run_sandbox_tool      — run a custom tool inside a scrubbed, timeout-bounded child process
 *
 * Security boundaries:
 *   - Custom tool scripts live outside sourceDir (<projectDir>/.agent-tools/) so they never leak into app ZIPs.
 *   - All file paths stay strictly inside sourceDir (realpath + trailing path.sep + symlink rejection).
 *   - Sensitive paths (.env*, secrets, credentials, keys, factory.db) are strictly blocked.
 *   - Static policy blocks child_process, net/tls/dns/http2, fetch, process.env, eval, new Function, worker_threads.
 *   - Execution uses execFile (shell: false), scrubbed env via buildChildEnv(), memory cap, and hard timeout.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { listFiles, writeFileAtomic } from '../../utils/fsx.js';
import { buildChildEnv } from '../../engineering/executor/policy.js';
import { invalidateProjectIndex } from '../../services/project-index.js';
import { checkAntiTruncateGuard } from '../../jobs/syntax-check.js';
import { validateBatchJsFiles, isJsCodePath } from '../ast-edit-guard.js';
import { assertActiveGeneration } from '../../ai/usage-context.js';

export const SANDBOX_TOOL_NAMES = Object.freeze([
  'get_workspace_status',
  'batch_write_files',
  'create_sandbox_tool',
  'list_sandbox_tools',
  'run_sandbox_tool',
]);

export const SANDBOX_READ_TOOL_NAMES = Object.freeze([
  'get_workspace_status',
  'list_sandbox_tools',
]);

export const SANDBOX_WRITE_TOOL_NAMES = Object.freeze([
  'batch_write_files',
  'create_sandbox_tool',
]);

export const SANDBOX_EXEC_TOOL_NAMES = Object.freeze([
  'run_sandbox_tool',
]);

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;
const MAX_CUSTOM_TOOLS = 16;
const MAX_TOOL_CODE_BYTES = 32 * 1024;
const MAX_BATCH_FILES = 8;
const MAX_WRITE_BYTES = 1.5 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 8000;

const SKIP_RE = /(^|\/)(node_modules|\.git|dist|build|coverage|\.next|vendor|\.cache|tmp|\.builder-sandboxes)(\/|$)/i;
const SENSITIVE_RE = /(^|\/)(\.env(?!\.(example|sample|template)$)[^/]*|\.git|\.svn|\.hg|node_modules|\.ssh|secrets?(?:\.[^/]*)?|credentials?(?:\.[^/]*)?|service[-_]?account[^/]*\.json|docker\.sock|factory\.db[^/]*)(\/|$)|(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519|.*\.(pem|key|p12|pfx|jks|keystore))$/i;

const DANGEROUS_CODE_PATTERNS = [
  { re: /\b(?:child_process|worker_threads|cluster|dgram|http2|net|tls|dns|inspector|v8|vm|readline)\b/i, reason: 'disallowed Node core module' },
  { re: /\bprocess\s*\.\s*(?:env|binding|dlopen|kill|mainModule|argv)\b/i, reason: 'access to host process environment/internals is blocked' },
  { re: /\beval\s*\(|\bnew\s+Function\b/i, reason: 'dynamic code evaluation is blocked' },
  { re: /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/i, reason: 'outbound network calls are blocked inside sandbox tools' },
  { re: /\b(?:ai-provider-hub|credentials\.json|factory\.db|\/etc\/|\/root\/|\/proc\/|\/sys\/|\.ssh)\b/i, reason: 'reference to protected host path or secret store is blocked' },
  { re: /\bimport\s*\(\s*[^'"`]/i, reason: 'dynamic non-literal import() is blocked' },
];

const ALLOWED_MODULES = new Set([
  'fs', 'node:fs',
  'fs/promises', 'node:fs/promises',
  'path', 'node:path',
  'crypto', 'node:crypto',
  'url', 'node:url',
  'util', 'node:util',
  'assert', 'node:assert',
  'assert/strict', 'node:assert/strict',
  'buffer', 'node:buffer',
  'stream', 'node:stream',
  'zlib', 'node:zlib',
]);

function safeRel(value) {
  const rel = String(value || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!rel || rel.includes('\0') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) {
    throw new Error(`Unsafe relative path: ${rel}`);
  }
  if (SENSITIVE_RE.test(rel)) {
    throw new Error(`Sensitive path blocked: ${rel}`);
  }
  return rel;
}

async function resolveConfinedWritePath(sourceDir, rel) {
  const root = await fs.realpath(sourceDir);
  const normalized = safeRel(rel);
  const parts = normalized.split('/');
  let cursor = root;
  let missingFrom = -1;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    try {
      const st = await fs.lstat(cursor);
      if (st.isSymbolicLink()) throw new Error(`Symbolic link blocked: ${normalized}`);
    } catch (err) {
      if (err.code === 'ENOENT') {
        missingFrom = i;
        break;
      }
      throw err;
    }
  }
  if (missingFrom >= 0) {
    const parentReal = await fs.realpath(path.join(root, ...parts.slice(0, missingFrom)));
    if (parentReal !== root && !parentReal.startsWith(root + path.sep)) {
      throw new Error('Path escaped workspace root.');
    }
    return { root, normalized, resolved: path.join(parentReal, ...parts.slice(missingFrom)) };
  }
  const resolved = await fs.realpath(cursor);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Path escaped workspace root.');
  }
  return { root, normalized, resolved };
}

export function resolveToolsDir({ sourceDir, project = null, projects = null } = {}) {
  if (project?.slug && typeof projects?.projectDir === 'function') {
    return path.join(projects.projectDir(project), '.agent-tools');
  }
  const key = createHash('sha256').update(path.resolve(String(sourceDir || 'default'))).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), 'paf-agent-tools', key);
}

async function readRegistry(toolsDir) {
  try {
    const raw = await fs.readFile(path.join(toolsDir, 'registry.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.tools) ? parsed.tools : [];
  } catch {
    return [];
  }
}

async function writeRegistry(toolsDir, tools) {
  await writeFileAtomic(
    path.join(toolsDir, 'registry.json'),
    `${JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), tools }, null, 2)}\n`,
    'utf8',
  );
}

export async function listCustomSandboxToolNames(opts = {}) {
  const toolsDir = resolveToolsDir(opts);
  const tools = await readRegistry(toolsDir);
  return tools.map((t) => String(t?.name || '')).filter(Boolean);
}

export function validateSandboxToolCode(code) {
  const text = String(code ?? '');
  if (!text.trim()) return { ok: false, reason: 'Tool code must not be empty.' };
  if (Buffer.byteLength(text, 'utf8') > MAX_TOOL_CODE_BYTES) {
    return { ok: false, reason: `Tool code exceeds ${MAX_TOOL_CODE_BYTES} bytes.` };
  }
  for (const rule of DANGEROUS_CODE_PATTERNS) {
    if (rule.re.test(text)) return { ok: false, reason: rule.reason };
  }
  // Validate every static import / require specifier against the strict allowlist
  const specRe = /(?:import\s+(?:[^'"]*from\s+)?|require\s*\(\s*)['"]([^'"]+)['"]/g;
  let match;
  while ((match = specRe.exec(text)) !== null) {
    const spec = String(match[1] || '').trim();
    if (!ALLOWED_MODULES.has(spec)) {
      return { ok: false, reason: `Module import not allowed inside sandbox tool: "${spec}". Allowed: ${[...ALLOWED_MODULES].filter((m) => m.startsWith('node:')).join(', ')}` };
    }
  }
  return { ok: true };
}

function truncateText(text, max = MAX_OUTPUT_CHARS) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n...[truncated ${s.length - max} chars]...` : s;
}

function execSandboxNode(filePath, { cwd, timeoutMs, stdinJson, env, permissionArgs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = ['--max-old-space-size=128', ...permissionArgs, filePath];
    const child = execFile(
      process.execPath,
      args,
      {
        cwd,
        env,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        shell: false,
      },
      (err, stdout, stderr) => {
        const timedOut = Boolean(err?.killed || err?.signal === 'SIGTERM' || err?.signal === 'SIGKILL');
        resolve({
          ok: !err,
          exitCode: typeof err?.code === 'number' ? err.code : (err ? 1 : 0),
          timedOut,
          durationMs: Date.now() - started,
          stdout: truncateText(stdout),
          stderr: truncateText(stderr),
          error: err && !timedOut ? String(err.message || err).slice(0, 400) : (timedOut ? `Timed out after ${timeoutMs}ms` : undefined),
        });
      },
    );
    try {
      child.stdin.write(stdinJson);
      child.stdin.end();
    } catch { /* child exited early */ }
  });
}

async function runGetWorkspaceStatus({ sourceDir, project, projects }) {
  const files = (await listFiles(sourceDir).catch(() => []))
    .filter((f) => !SKIP_RE.test(f) && !SENSITIVE_RE.test(f));
  const entries = [];
  let totalBytes = 0;
  for (const rel of files.slice(0, 120)) {
    const abs = path.join(sourceDir, rel);
    const st = await fs.stat(abs).catch(() => null);
    if (!st || !st.isFile()) continue;
    totalBytes += st.size;
    entries.push({ path: rel, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let pkg = null;
  try {
    const raw = await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8');
    const p = JSON.parse(raw);
    pkg = {
      name: p.name || '',
      version: p.version || '',
      type: p.type || '',
      scripts: Object.keys(p.scripts || {}),
      dependencies: Object.keys(p.dependencies || {}).slice(0, 40),
    };
  } catch { /* no package.json yet */ }
  let hasHealth = false;
  for (const srv of ['src/server.js', 'server.js', 'src/index.js', 'index.js']) {
    const txt = await fs.readFile(path.join(sourceDir, srv), 'utf8').catch(() => '');
    if (/\/health/.test(txt)) { hasHealth = true; break; }
  }
  const customTools = await readRegistry(resolveToolsDir({ sourceDir, project, projects }));
  return {
    ok: true,
    fileCount: files.length,
    totalBytes,
    recentFiles: entries.slice(0, 12).map(({ path: p, bytes }) => ({ path: p, bytes })),
    allFiles: files.slice(0, 80),
    package: pkg,
    hasHealthEndpoint: hasHealth,
    hasPublicIndex: files.includes('public/index.html') || files.includes('index.html'),
    hasStylesCss: files.includes('public/styles.css') || files.includes('styles.css'),
    hasAppJs: files.includes('public/app.js') || files.includes('app.js'),
    customSandboxTools: customTools.map((t) => ({ name: t.name, description: t.description })),
  };
}

const CRITICAL_EDIT_ONLY_RE = /(?:^|\/)(?:package\.json|(?:src\/)?server\.js|public\/(?:app\.js|index\.html|styles\.css)|Dockerfile|docker-compose\.ya?ml|config_options\.ya?ml|solohost\/.*)$/i;

const STARTER_INFRA_PROTECTED_RE = /(?:^|\/)(?:package\.json|(?:src\/)?server\.js|Dockerfile|docker-compose\.ya?ml|config_options\.ya?ml|solohost\/.*)$/i;

async function runBatchWriteFiles({ sourceDir, action, allowWrite, onChange, snapshots, project, preferOverwrite, isWeakModel = false, allowTemplateRedesign = false }) {
  if (!allowWrite) return { ok: false, error: 'Writes are disabled in this agent scope.' };
  const files = Array.isArray(action?.files) ? action.files : [];
  if (!files.length) return { ok: false, error: 'batch_write_files requires a non-empty "files" array of { path, content }.' };
  if (files.length > MAX_BATCH_FILES) {
    return { ok: false, error: `batch_write_files supports at most ${MAX_BATCH_FILES} files per call (got ${files.length}).` };
  }
  const prepared = [];
  const failed = [];
  const beforeMap = new Map();
  for (const item of files) {
    const relRaw = item?.path;
    const content = String(item?.content ?? '');
    try {
      if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
        throw new Error(`Exceeds ${MAX_WRITE_BYTES}-byte limit`);
      }
      const { normalized, resolved } = await resolveConfinedWritePath(sourceDir, relRaw);
      const before = await fs.readFile(resolved, 'utf8').catch(() => null);
      const allowOverwrite = Boolean(item?.overwrite) || Boolean(action?.overwrite) || Boolean(preferOverwrite);
      if (before !== null && !allowOverwrite) {
        throw new Error(`File already exists: ${normalized} (pass overwrite:true)`);
      }
      if (before !== null && before === content) {
        prepared.push({ normalized, resolved, before, content, unchanged: true });
        beforeMap.set(normalized, before);
        continue;
      }
      const guardRe = allowTemplateRedesign ? STARTER_INFRA_PROTECTED_RE : CRITICAL_EDIT_ONLY_RE;
      if (before !== null && isWeakModel && Buffer.byteLength(before, 'utf8') >= 400 && guardRe.test(normalized)) {
        throw new Error(`WEAK_MODEL_CRITICAL_OVERWRITE_BLOCKED: Full overwrite of existing critical file "${normalized}" is blocked for lightweight models. Use search_replace for targeted edits instead.`);
      }
      if (before !== null && allowOverwrite) {
        const truncGuard = checkAntiTruncateGuard({ path: normalized, before, after: content, allowTemplateRedesign });
        if (!truncGuard.ok) throw new Error(truncGuard.message);
      }
      beforeMap.set(normalized, before);
      prepared.push({ normalized, resolved, before, content, unchanged: false });
    } catch (err) {
      failed.push({ path: String(relRaw || ''), error: String(err?.message || err).slice(0, 240) });
    }
  }
  // AST- & symbol-aware validation across the entire batch before mutating disk
  const jsCandidates = prepared.filter((p) => !p.unchanged && isJsCodePath(p.normalized));
  if (jsCandidates.length) {
    const astCheck = await validateBatchJsFiles({
      sourceDir,
      files: prepared.map((p) => ({ path: p.normalized, content: p.content })),
      beforeMap,
      checkMissingRelativeImports: false,
    });
    if (!astCheck.ok) {
      const blockedSet = new Set(astCheck.errors.map((e) => e.path));
      for (const err of astCheck.errors) {
        failed.push({
          path: err.path,
          code: err.code,
          error: err.error,
          hint: err.hint,
          ...(err.existingSymbols ? { existingSymbols: err.existingSymbols } : {}),
        });
      }
      for (let i = prepared.length - 1; i >= 0; i -= 1) {
        if (blockedSet.has(prepared[i].normalized)) prepared.splice(i, 1);
      }
    }
  }
  const written = [];
  let snapTaken = false;
  for (const item of prepared) {
    const { normalized, resolved, before, content, unchanged } = item;
    if (unchanged) {
      written.push({ path: normalized, bytes: Buffer.byteLength(content, 'utf8'), unchanged: true, changed: false });
      continue;
    }
    try {
      if (before !== null && !snapTaken && snapshots?.create && project) {
        await snapshots.create(project, 'before-batch-write').catch(() => {});
        snapTaken = true;
      }
      assertActiveGeneration();
      await writeFileAtomic(resolved, content, 'utf8');
      invalidateProjectIndex(sourceDir);
      if (typeof onChange === 'function') {
        try {
          onChange({ path: normalized, tool: 'batch_write_files', before: before ?? '', after: content, created: before === null });
        } catch { /* ignore listener error */ }
      }
      written.push({ path: normalized, bytes: Buffer.byteLength(content, 'utf8'), created: before === null, changed: true, unchanged: false });
    } catch (err) {
      failed.push({ path: normalized, error: String(err?.message || err).slice(0, 240) });
    }
  }
  const changedCount = written.filter((w) => w.changed).length;
  return {
    ok: failed.length === 0 && written.length > 0,
    changed: changedCount > 0,
    unchanged: changedCount === 0 && failed.length === 0,
    writtenCount: changedCount,
    written,
    ...(failed.length ? { failed, error: `${failed.length} file(s) failed in batch_write_files.` } : {}),
  };
}

async function runCreateSandboxTool({ sourceDir, action, allowWrite, project, projects }) {
  if (!allowWrite) return { ok: false, error: 'Creating sandbox tools requires write permission.' };
  const name = String(action?.name || '').trim().toLowerCase();
  if (!TOOL_NAME_RE.test(name)) {
    return { ok: false, error: 'Invalid tool name. Use lowercase letters, digits, underscores (2–41 chars, starting with a letter).' };
  }
  const description = String(action?.description || '').trim().slice(0, 260);
  if (!description) return { ok: false, error: 'create_sandbox_tool requires a short description.' };
  const code = String(action?.code ?? '');
  const check = validateSandboxToolCode(code);
  if (!check.ok) return { ok: false, error: `Sandbox policy rejected tool "${name}": ${check.reason}` };

  const toolsDir = resolveToolsDir({ sourceDir, project, projects });
  await fs.mkdir(toolsDir, { recursive: true });
  const registry = await readRegistry(toolsDir);
  const existingIdx = registry.findIndex((t) => t.name === name);
  if (existingIdx < 0 && registry.length >= MAX_CUSTOM_TOOLS) {
    return { ok: false, error: `Maximum ${MAX_CUSTOM_TOOLS} custom sandbox tools per project reached.` };
  }
  const toolFile = path.join(toolsDir, `${name}.mjs`);
  const resolved = path.resolve(toolFile);
  if (!resolved.startsWith(path.resolve(toolsDir) + path.sep)) {
    return { ok: false, error: 'Invalid tool file path.' };
  }
  assertActiveGeneration();
  await writeFileAtomic(resolved, code, 'utf8');
  const entry = {
    name,
    description,
    file: `${name}.mjs`,
    bytes: Buffer.byteLength(code, 'utf8'),
    updatedAt: new Date().toISOString(),
  };
  if (existingIdx >= 0) registry[existingIdx] = entry;
  else registry.push(entry);
  await writeRegistry(toolsDir, registry);
  return {
    ok: true,
    created: existingIdx < 0,
    toolName: name,
    description,
    bytes: entry.bytes,
    usageHint: `Call run_sandbox_tool with { name: "${name}", input: { ... } }. Export default async function({ input, workspaceDir }) returning JSON.`,
  };
}

async function runListSandboxTools({ sourceDir, project, projects }) {
  const toolsDir = resolveToolsDir({ sourceDir, project, projects });
  const tools = await readRegistry(toolsDir);
  return {
    ok: true,
    count: tools.length,
    tools: tools.map(({ name, description, bytes, updatedAt }) => ({ name, description, bytes, updatedAt })),
  };
}

async function runExecuteSandboxTool({ sourceDir, action, allowExec, allowWrite = false, project, projects }) {
  if (!allowExec) return { ok: false, error: 'Executing sandbox tools requires exec permission.' };
  const name = String(action?.name || '').trim().toLowerCase();
  if (!TOOL_NAME_RE.test(name)) return { ok: false, error: 'Invalid sandbox tool name.' };
  const toolsDir = resolveToolsDir({ sourceDir, project, projects });
  const registry = await readRegistry(toolsDir);
  const entry = registry.find((t) => t.name === name);
  if (!entry) {
    return { ok: false, error: `Sandbox tool "${name}" not found. Call list_sandbox_tools or create_sandbox_tool first.` };
  }
  const toolFile = path.resolve(toolsDir, `${name}.mjs`);
  if (!toolFile.startsWith(path.resolve(toolsDir) + path.sep)) {
    return { ok: false, error: 'Tool path escaped sandbox directory.' };
  }
  const code = await fs.readFile(toolFile, 'utf8').catch(() => null);
  if (code == null) return { ok: false, error: `Tool file missing for "${name}".` };
  const policyCheck = validateSandboxToolCode(code);
  if (!policyCheck.ok) return { ok: false, error: `Sandbox policy blocked "${name}": ${policyCheck.reason}` };

  const srcReal = await fs.realpath(sourceDir);
  const toolsReal = await fs.realpath(toolsDir);
  const toolRealFile = path.join(toolsReal, `${name}.mjs`);
  const runnerFile = path.join(toolsReal, `.__runner_${name}.mjs`);
  const runnerSrc = [
    `import { pathToFileURL } from 'node:url';`,
    `import path from 'node:path';`,
    `const mod = await import(pathToFileURL(${JSON.stringify(toolRealFile)}).href);`,
    `const chunks = [];`,
    `for await (const c of process.stdin) chunks.push(c);`,
    `const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');`,
    `const fn = mod.default || mod.run;`,
    `if (typeof fn !== 'function') throw new Error('Sandbox tool must export default async function({ input, workspaceDir })');`,
    `const result = await fn({ input: payload.input ?? {}, workspaceDir: path.resolve(payload.workspaceDir) });`,
    `if (result !== undefined) console.log(JSON.stringify({ __sandbox_result: result }));`,
  ].join('\n');
  await fs.writeFile(runnerFile, runnerSrc, 'utf8');

  const homeDir = path.join(os.tmpdir(), 'paf-sandbox-home');
  const cacheDir = path.join(os.tmpdir(), 'paf-sandbox-cache');
  await fs.mkdir(homeDir, { recursive: true }).catch(() => {});
  await fs.mkdir(cacheDir, { recursive: true }).catch(() => {});
  const env = buildChildEnv({ homeDir, cacheDir });
  const timeoutMs = Math.min(Math.max(Number(action?.timeoutMs) || 10_000, 1_000), 20_000);
  const stdinJson = JSON.stringify({ input: action?.input ?? {}, workspaceDir: srcReal });

  try {
    // Use Node 22 permission model to confine filesystem strictly to workspaceDir + toolsDir
    const permArgs = [
      '--permission',
      `--allow-fs-read=${srcReal}`,
      `--allow-fs-read=${toolsReal}`,
      ...(allowWrite ? [`--allow-fs-write=${srcReal}`] : []),
    ];
    let execRes = await execSandboxNode(runnerFile, { cwd: srcReal, timeoutMs, stdinJson, env, permissionArgs: permArgs });
    // Gracefully fall back if current Node binary rejects --permission flag
    if (!execRes.ok && /bad option:\s*--permission/i.test(execRes.stderr || '')) {
      execRes = await execSandboxNode(runnerFile, { cwd: srcReal, timeoutMs, stdinJson, env, permissionArgs: [] });
    }
    let parsedResult = undefined;
    const lines = String(execRes.stdout || '').split(/\r?\n/).reverse();
    for (const line of lines) {
      if (line.includes('"__sandbox_result"')) {
        try {
          parsedResult = JSON.parse(line).__sandbox_result;
          break;
        } catch { /* ignore */ }
      }
    }
    return {
      ok: execRes.ok,
      toolName: name,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      durationMs: execRes.durationMs,
      ...(parsedResult !== undefined ? { result: parsedResult } : {}),
      stdout: execRes.stdout,
      stderr: execRes.stderr,
      ...(execRes.error ? { error: execRes.error } : {}),
    };
  } finally {
    await fs.unlink(runnerFile).catch(() => {});
  }
}

export async function runSandboxTool(action, ctx = {}) {
  const tool = String(action?.tool || '').trim();
  const sourceDir = ctx.sourceDir;
  if (!sourceDir) return { tool, ok: false, error: 'sourceDir is required.' };
  try {
    if (tool === 'get_workspace_status') return { tool, ...(await runGetWorkspaceStatus({ sourceDir, project: ctx.project, projects: ctx.projects })) };
    if (tool === 'batch_write_files') return { tool, ...(await runBatchWriteFiles({ sourceDir, action, allowWrite: ctx.allowWrite, onChange: ctx.onChange, snapshots: ctx.snapshots, project: ctx.project, preferOverwrite: ctx.preferOverwrite, isWeakModel: Boolean(ctx.isWeakModel), allowTemplateRedesign: Boolean(ctx.allowTemplateRedesign) })) };
    if (tool === 'create_sandbox_tool') return { tool, ...(await runCreateSandboxTool({ sourceDir, action, allowWrite: ctx.allowWrite, project: ctx.project, projects: ctx.projects })) };
    if (tool === 'list_sandbox_tools') return { tool, ...(await runListSandboxTools({ sourceDir, project: ctx.project, projects: ctx.projects })) };
    if (tool === 'run_sandbox_tool') return { tool, ...(await runExecuteSandboxTool({ sourceDir, action, allowExec: ctx.allowExec, allowWrite: Boolean(ctx.allowWrite), project: ctx.project, projects: ctx.projects })) };
    return { tool, ok: false, error: `Unknown sandbox tool: ${tool}` };
  } catch (err) {
    return { tool, ok: false, error: String(err?.message || err).slice(0, 400) };
  }
}
