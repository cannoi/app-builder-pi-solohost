/**
 * Strictly READ-ONLY inspection tools for AI Panel.
 * Zero write methods, zero shell execution.
 * Workspace isolation + symlink/traversal/secret protection + ~16KB cap + redaction.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { redactDeep, redactText, capText } from './redact.js';
import { GENERAL_PROJECT_KEY } from './memory.js';

const DEFAULT_MAX_BYTES = 16 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'attachments', 'snapshots']);
const FORBIDDEN_PATH_RE = /(^|\/)(\.env(\..+)?|\.git|node_modules|id_rsa|id_ed25519|.*credentials.*\.json|.*secret.*\.json)$|\.(pem|key|p12|pfx|crt|jks|keystore)$/i;

function isSensitiveRelPath(rel = '') {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  // .env.example / .env.sample / .env.template are non-secret templates and allowed
  if (/(^|\/)\.env\.(example|sample|template)$/i.test(norm)) return false;
  return FORBIDDEN_PATH_RE.test(norm);
}

async function resolveSafeProjectFile(sourceDir, relPath) {
  const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..') || path.isAbsolute(relPath || '')) {
    throw Object.assign(new Error('Path traversal is forbidden.'), { code: 'FORBIDDEN_PATH' });
  }
  if (isSensitiveRelPath(cleanRel)) {
    throw Object.assign(new Error(`Access to sensitive path blocked: ${cleanRel}`), { code: 'SENSITIVE_PATH' });
  }
  const realRoot = await fs.realpath(sourceDir).catch(() => path.resolve(sourceDir));
  const candidate = path.resolve(realRoot, cleanRel);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error('Path escapes project root.'), { code: 'FORBIDDEN_PATH' });
  }
  const lstat = await fs.lstat(candidate).catch(() => null);
  if (!lstat) {
    throw Object.assign(new Error(`File not found: ${cleanRel}`), { code: 'NOT_FOUND' });
  }
  if (lstat.isSymbolicLink()) {
    const target = await fs.realpath(candidate).catch(() => '');
    if (!target || (!target.startsWith(realRoot + path.sep) && target !== realRoot)) {
      throw Object.assign(new Error('Symlink outside project root blocked.'), { code: 'SYMLINK_ESCAPE' });
    }
  }
  const realTarget = await fs.realpath(candidate).catch(() => candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error('Resolved path escapes project root.'), { code: 'FORBIDDEN_PATH' });
  }
  return { full: realTarget, rel: cleanRel, root: realRoot };
}

async function collectTree(rootDir, currentDir = rootDir, prefix = '', out = [], limit = 200) {
  if (out.length >= limit) return out;
  const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
  const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (isSensitiveRelPath(rel)) continue;
    if (entry.isSymbolicLink()) {
      const target = await fs.realpath(path.join(currentDir, entry.name)).catch(() => '');
      if (!target || (!target.startsWith(realRoot + path.sep) && target !== realRoot)) continue;
    }
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(`${rel}/`);
      await collectTree(rootDir, full, rel, out, limit);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export class PanelReadTools {
  constructor({ projects = null, jobs = null, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    this.projects = projects;
    this.jobs = jobs;
    this.maxBytes = maxBytes;
  }

  #resolveTargetProject(args = {}, { boundProjectKey = GENERAL_PROJECT_KEY, allowCrossProject = false, userRequested = false } = {}) {
    const requestedId = String(args.projectId || args.id || '').trim();
    const bound = String(boundProjectKey || GENERAL_PROJECT_KEY).trim();

    let targetId = requestedId || (bound !== GENERAL_PROJECT_KEY ? bound : '');
    if (!targetId) {
      throw Object.assign(new Error('No project selected for inspection.'), { code: 'NO_PROJECT' });
    }
    if (bound !== GENERAL_PROJECT_KEY && requestedId && requestedId !== bound) {
      if (!(allowCrossProject && userRequested)) {
        throw Object.assign(new Error(`Cross-project access blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
      }
    }
    if (!this.projects?.get) {
      throw Object.assign(new Error('Project store unavailable.'), { code: 'UNAVAILABLE' });
    }
    const project = this.projects.get(targetId);
    if (!project) {
      throw Object.assign(new Error(`Project not found: ${targetId}`), { code: 'NOT_FOUND' });
    }
    if (bound !== GENERAL_PROJECT_KEY && project.id !== bound && !(allowCrossProject && userRequested)) {
      throw Object.assign(new Error(`Cross-project access blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
    }
    return {
      project,
      crossProjectSource: bound !== GENERAL_PROJECT_KEY && project.id !== bound ? project.name || project.id : null,
    };
  }

  async run(toolName, args = {}, opts = {}) {
    const name = String(toolName || '').trim();
    const raw = await this.#execute(name, args || {}, opts);
    const redacted = redactDeep(raw);
    const serialized = JSON.stringify(redacted);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxBytes) {
      const capped = capText(serialized, this.maxBytes);
      return {
        tool: name,
        truncated: true,
        preview: capped.text,
      };
    }
    return redacted;
  }

  async #execute(name, args, opts) {
    switch (name) {
      case 'list_projects': {
        const list = typeof this.projects?.list === 'function' ? this.projects.list() : [];
        return {
          projects: list.slice(0, 60).map((p) => ({
            id: p.id,
            slug: p.slug,
            name: p.name,
            status: p.status,
            version: p.version,
            updated_at: p.updated_at,
          })),
        };
      }

      case 'get_project': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          id: project.id,
          slug: project.slug,
          name: project.name,
          idea: redactText(String(project.idea || '').slice(0, 1500)),
          status: project.status,
          version: project.version,
          stack: project.stack || {},
          updated_at: project.updated_at,
        };
      }

      case 'tree': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const entries = await collectTree(sourceDir, sourceDir, '', [], Math.min(250, Number(args.limit) || 180));
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          files: entries,
        };
      }

      case 'read_file': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const { full, rel } = await resolveSafeProjectFile(sourceDir, args.path || args.file || '');
        const text = await fs.readFile(full, 'utf8');
        const lines = text.split('\n');
        const start = Math.max(1, Number(args.startLine || 1));
        const end = Math.min(lines.length, Number(args.endLine || Math.min(lines.length, start + 249)));
        const slice = lines.slice(start - 1, end).join('\n');
        const capped = capText(slice, Math.min(this.maxBytes - 512, 14000));
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          path: rel,
          startLine: start,
          endLine: end,
          totalLines: lines.length,
          truncated: capped.truncated || end < lines.length,
          content: capped.text,
        };
      }

      case 'search_code': {
        const query = String(args.query || '').trim();
        if (!query) throw Object.assign(new Error('query is required'), { code: 'BAD_INPUT' });
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const sourceDir = this.projects.sourceDir(project.slug);
        const tree = await collectTree(sourceDir, sourceDir, '', [], 200);
        const files = tree.filter((entry) => !entry.endsWith('/'));
        const qLower = query.toLowerCase();
        const matches = [];
        for (const rel of files) {
          if (matches.length >= 25) break;
          if (/\.(png|jpe?g|gif|webp|ico|zip|wasm|pdf|woff2?)$/i.test(rel)) continue;
          const safe = await resolveSafeProjectFile(sourceDir, rel).catch(() => null);
          if (!safe) continue;
          const body = await fs.readFile(safe.full, 'utf8').catch(() => '');
          if (!body || body.length > 200_000) continue;
          const lines = body.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(qLower)) {
              matches.push({ path: rel, line: i + 1, text: redactText(lines[i]).slice(0, 200) });
              if (matches.length >= 25) break;
            }
          }
        }
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          query,
          matches,
        };
      }

      case 'get_builder_memory': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const [taskContext, workingMemory, workPlan, handoff, ledger] = await Promise.all([
          this.projects.readMetadata(project, 'task-context.json', null),
          this.projects.readMetadata(project, 'agent-working-memory.json', null),
          this.projects.readMetadata(project, 'work-plan.json', null),
          this.projects.readMetadata(project, 'handoff.json', null),
          this.projects.readMetadata(project, 'agent-attempt-ledger.json', null),
        ]);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          taskContext,
          workingMemory,
          workPlan,
          handoff,
          attemptLedger: ledger ? { attempts: (ledger.attempts || []).slice(-10) } : null,
        };
      }

      case 'get_chat_history': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const n = Math.max(1, Math.min(40, Number(args.n || args.limit || 15)));
        const rows = await this.projects.chatHistory(project).catch(() => []);
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          messages: (rows || []).slice(-n),
        };
      }

      case 'get_jobs': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const list = typeof this.jobs?.list === 'function' ? this.jobs.list({ projectId: project.id, limit: 20 }) : [];
        return {
          ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}),
          projectId: project.id,
          jobs: list,
        };
      }

      case 'get_job': {
        const jobId = String(args.jobId || args.id || '').trim();
        if (!jobId) throw Object.assign(new Error('jobId required'), { code: 'BAD_INPUT' });
        const job = typeof this.jobs?.get === 'function' ? this.jobs.get(jobId) : null;
        if (!job) throw Object.assign(new Error(`Job not found: ${jobId}`), { code: 'NOT_FOUND' });
        const bound = String(opts.boundProjectKey || GENERAL_PROJECT_KEY);
        if (bound !== GENERAL_PROJECT_KEY && job.project_id && job.project_id !== bound && !(opts.allowCrossProject && opts.userRequested)) {
          throw Object.assign(new Error(`Cross-project job access blocked for workspace ${bound}.`), { code: 'WORKSPACE_ISOLATION' });
        }
        return job;
      }

      case 'get_runtime': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const runtime = await this.projects.readMetadata(project, 'runtime.json', null);
        return { ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}), projectId: project.id, runtime };
      }

      case 'get_diagnosis': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const diagnosis = await this.projects.readMetadata(project, 'project-diagnosis.json', null);
        return { ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}), projectId: project.id, diagnosis };
      }

      case 'get_advisor': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const advisor = await this.projects.readMetadata(project, 'builder-advisor.json', null);
        return { ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}), projectId: project.id, advisor };
      }

      case 'get_release_state': {
        const { project, crossProjectSource } = this.#resolveTargetProject(args, opts);
        const pending = await this.projects.readMetadata(project, 'release-pending.json', null);
        const gh = await this.projects.readMetadata(project, 'release-state.json', null);
        return { ...(crossProjectSource ? { _sourceProject: crossProjectSource } : {}), projectId: project.id, pending, release: gh };
      }

      default:
        throw Object.assign(new Error(`Unknown read tool: ${name}`), { code: 'UNKNOWN_TOOL' });
    }
  }
}

export default PanelReadTools;
