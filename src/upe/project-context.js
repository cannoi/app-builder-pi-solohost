import fs from 'node:fs/promises';
import path from 'node:path';
import { listFiles } from '../utils/fsx.js';
import { recordUnifiedToolOperation } from './runtime.js';

const SECRET_NAME = /(^|\/)(\.env(?!\.(?:example|sample|template)$)(?:\..*)?|.*(?:secret|credential|token|private.?key).*)$/i;
const IGNORE = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.cache']);
const IMPORTANT = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Dockerfile|docker-compose\.ya?ml|compose\.ya?ml|config_options\.ya?ml|README(?:\.md)?|\.env\.example)$/i;
const CODE = /\.(?:[cm]?[jt]sx?|html|css|scss|json|ya?ml|py|go|rs|sql|md)$/i;
const MAX_FILES = 5000;
const MAX_READ = 160_000;

export const PERMISSION_PROFILES = Object.freeze({
  READ_ONLY: { canWrite: false, canTest: false, canDeploy: false },
  CONTROLLED_WRITE: { canWrite: true, canTest: false, canDeploy: false },
  TEST: { canWrite: false, canTest: true, canDeploy: false },
  DEPLOY: { canWrite: true, canTest: true, canDeploy: true },
});

function inside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function redact(text) {
  return String(text || '')
    .replace(/((?:api[_-]?key|token|password|secret|client[_-]?secret)\s*[=:]\s*)(["'])(.*?)\2/gi, '$1$2[REDACTED]$2')
    .replace(/((?:api[_-]?key|token|password|secret|client[_-]?secret)\s*[=:]\s*)[^\s,;"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]');
}

export class ProjectContext {
  constructor(root, { maxFiles = MAX_FILES, maxReadBytes = MAX_READ } = {}) {
    this.root = path.resolve(root);
    this.maxFiles = Math.max(1, Math.min(MAX_FILES, Number(maxFiles) || MAX_FILES));
    this.maxReadBytes = Math.max(1024, Math.min(MAX_READ, Number(maxReadBytes) || MAX_READ));
    this.cache = new Map();
  }

  resolve(relativePath) {
    const target = path.resolve(this.root, String(relativePath || '.'));
    if (!inside(this.root, target)) throw new Error('Project context path escapes project root.');
    return target;
  }

  async list({ includeIgnored = false, limit = this.maxFiles, track = true } = {}) {
    const all = await listFiles(this.root);
    const result = all.filter((rel) => includeIgnored || !rel.split('/').some((part) => IGNORE.has(part)))
      .slice(0, Math.min(this.maxFiles, Math.max(1, Number(limit) || this.maxFiles)))
      .map((file) => ({ path: file, important: IMPORTANT.test(file), code: CODE.test(file), secret: SECRET_NAME.test(file) }));
    if (track) recordUnifiedToolOperation({ tool: 'project-context', operation: 'list', status: 'COMPLETED', summary: `Listed ${result.length} files` });
    return result;
  }

  async search(query, { limit = 30, extensions = null } = {}) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return [];
    const terms = needle.split(/\s+/).filter(Boolean).slice(0, 8);
    const files = await this.list({ limit: this.maxFiles });
    const results = [];
    for (const item of files) {
      if (item.secret || !item.code || (extensions && !extensions.includes(path.extname(item.path)))) continue;
      const body = await this.read(item.path, { maxBytes: 48_000, track: false }).catch(() => null);
      if (!body?.content) continue;
      const lines = body.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const lower = lines[i].toLowerCase();
        if (terms.some((term) => lower.includes(term))) {
          results.push({ path: item.path, line: i + 1, text: lines[i].slice(0, 500) });
          if (results.length >= limit) return results;
        }
      }
    }
    recordUnifiedToolOperation({ tool: 'project-context', operation: 'search', status: 'COMPLETED', summary: `Search returned ${results.length} matches` });
    return results;
  }

  async read(relativePath, { startLine = 1, endLine = null, maxBytes = this.maxReadBytes, allowSecret = false, track = true } = {}) {
    const target = this.resolve(relativePath);
    const rel = path.relative(this.root, target).split(path.sep).join('/');
    if (!allowSecret && SECRET_NAME.test(rel)) throw new Error('Reading secret-bearing files is disabled.');
    const [realRoot, realTarget] = await Promise.all([fs.realpath(this.root), fs.realpath(target)]);
    if (!inside(realRoot, realTarget)) throw new Error('Project context symlink escapes project root.');
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Only regular project files can be read.');
    const bytes = await fs.readFile(target);
    const readLimit = Math.max(1024, Math.min(this.maxReadBytes, Number(maxBytes) || this.maxReadBytes));
    const text = bytes.subarray(0, Math.min(bytes.length, readLimit)).toString('utf8');
    const lines = text.split(/\r?\n/);
    const from = Math.max(1, Number(startLine) || 1);
    const to = Math.min(lines.length, Number(endLine) || lines.length);
    const content = redact(lines.slice(from - 1, to).join('\n'));
    this.cache.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, content });
    if (track) recordUnifiedToolOperation({ tool: 'project-context', operation: 'read', target: rel, status: 'COMPLETED', summary: `Read lines ${from}-${to}` });
    return { path: rel, content, startLine: from, endLine: to, totalLines: lines.length, truncated: bytes.length > readLimit };
  }

  async manifest() {
    const files = await this.list();
    return files.map(({ path: file, important, code, secret }) => ({ path: file, important, code, secret, readable: !secret }));
  }

  async inspect() {
    const files = await this.list({ track: false });
    const routeFiles = files.filter((f) => /(^|\/)(routes?|controllers?|api)(\/|\.)|(^|\/)api\//i.test(f.path)).slice(0, 30);
    const databaseFiles = files.filter((f) => /(^|\/)(migrations?|schema|prisma|drizzle)(\/|\.)|\.(?:sql|prisma)$/i.test(f.path)).slice(0, 30);
    const selected = [...new Map([...files.filter((f) => f.important && !f.secret), ...routeFiles, ...databaseFiles].map((f) => [f.path, f])).values()].slice(0, 60);
    const reads = await Promise.all(selected.map((f) => this.read(f.path, { maxBytes: 12_000, track: false }).catch((error) => ({ path: f.path, error: error.message }))));
    const packageFile = reads.find((f) => f.path === 'package.json');
    let packageJson = null;
    try { packageJson = packageFile ? JSON.parse(packageFile.content) : null; } catch { packageJson = { invalid: true }; }
    const joined = reads.map((f) => f.content || '').join('\n');
    const environmentVariables = [...new Set([
      ...[...joined.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]),
      ...[...joined.matchAll(/process\.env\[['\"]([A-Z][A-Z0-9_]*)['\"]\]/g)].map((m) => m[1]),
      ...[...joined.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=/gm)].map((m) => m[1]),
    ])].slice(0, 100);
    recordUnifiedToolOperation({ tool: 'project-context', operation: 'inspect', status: 'COMPLETED', summary: `Inspected manifests, ${routeFiles.length} route files and ${databaseFiles.length} data files` });
    return {
      root: this.root,
      fileCount: files.length,
      files: files.map(({ path: file, important, code }) => ({ path: file, important, code })),
      manifests: reads,
      packageJson,
      dependencies: { ...(packageJson?.dependencies || {}), ...(packageJson?.devDependencies || {}) },
      routeFiles: routeFiles.map((f) => f.path),
      databaseFiles: databaseFiles.map((f) => f.path),
      environmentVariables,
      deploymentFiles: files.filter((f) => /docker|compose|config_options|\.ya?ml$/i.test(f.path)).map((f) => f.path).slice(0, 100),
    };
  }
}

export function createProjectContext(root, options) { return new ProjectContext(root, options); }
