/**
 * Project Context, Rules & On-Demand Skills Loader.
 *
 * - Reads project-local rules files (AI_RULES.md, AGENTS.md, .ai-rules.md) safely:
 *   symlink-rejected, path-confined, size-capped, secret-redacted.
 * - Matches only relevant concise engineering skills on demand by stack/task keywords
 *   (never dumps all skills into every prompt).
 * - Builds a structured project snapshot reusing src/services/project-index.js.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { getProjectIndex } from '../services/project-index.js';
import { redactText } from '../engineering/redact.js';

export const PROJECT_RULE_FILES = Object.freeze(['AI_RULES.md', 'AGENTS.md', '.ai-rules.md']);
const MAX_RULE_BYTES = 16 * 1024;
const MAX_RULE_TOTAL_CHARS = 12_000;

export const BUILTIN_SKILLS = Object.freeze([
  {
    id: 'express-api',
    triggers: ['express', 'api', 'route', 'endpoint', 'rest', 'backend', 'server'],
    guidance: 'Validate request bodies/params explicitly, return consistent JSON errors with proper HTTP status codes, expose GET /health returning 200 OK, and avoid unhandled async rejections.',
  },
  {
    id: 'sqlite-persistence',
    triggers: ['sqlite', 'database', 'db', 'sql', 'persist', 'table', 'migration'],
    guidance: 'Use parameterized SQL queries (never interpolate user input), initialize schema idempotently at startup, and persist files inside the configured data directory rather than temp memory.',
  },
  {
    id: 'solohost-packaging',
    triggers: ['solohost', 'docker', 'compose', 'config_options', 'deploy', 'container'],
    guidance: 'Keep Dockerfile minimal, bind docker-compose ports to 127.0.0.1, set pi.ui.primary label, keep config_options.yml lean, and never embed secrets inside compose or image layers.',
  },
  {
    id: 'responsive-ui',
    triggers: ['ui', 'css', 'html', 'mobile', 'desktop', 'responsive', 'layout', 'design', 'form'],
    guidance: 'Ensure mobile-first layout without horizontal overflow, accessible labels for inputs/buttons, loading/empty/error states wired to real API calls, and zero hardcoded mock data pretending to be persisted.',
  },
  {
    id: 'security-baseline',
    triggers: ['auth', 'login', 'password', 'upload', 'fetch', 'url', 'shell', 'exec', 'command', 'secret', 'token'],
    guidance: 'Keep secrets server-side only, never pass untrusted input into shell commands or raw HTML injection, enforce path confinement on file operations, and validate external URLs against SSRF.',
  },
]);

async function readRuleFileSafe(rootReal, relName) {
  const full = path.resolve(rootReal, relName);
  if (full !== rootReal && !full.startsWith(rootReal + path.sep)) return null;
  try {
    const lstat = await fs.lstat(full);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_RULE_BYTES) return null;
    const raw = await fs.readFile(full, 'utf8');
    const clean = redactText(raw).trim();
    if (!clean) return null;
    return { path: relName, content: clean.slice(0, 6000), truncated: clean.length > 6000 };
  } catch {
    return null;
  }
}

/**
 * Load project rules (AI_RULES.md / AGENTS.md / .ai-rules.md) safely from sourceDir.
 */
export async function loadProjectRules(sourceDir) {
  if (!sourceDir) return [];
  let rootReal;
  try {
    rootReal = await fs.realpath(sourceDir);
  } catch {
    return [];
  }
  const found = [];
  let used = 0;
  for (const name of PROJECT_RULE_FILES) {
    if (used >= MAX_RULE_TOTAL_CHARS) break;
    const item = await readRuleFileSafe(rootReal, name);
    if (!item) continue;
    const remaining = MAX_RULE_TOTAL_CHARS - used;
    const content = item.content.slice(0, remaining);
    found.push({
      path: item.path,
      content,
      truncated: item.truncated || content.length < item.content.length,
    });
    used += content.length;
  }
  return found;
}

/**
 * Return only skills relevant to the current task and detected project stack (max 3).
 */
export function matchSkillsForTask({ stack = null, prompt = '', maxSkills = 3 } = {}) {
  const tokens = [
    String(prompt || ''),
    ...(stack?.languages || []),
    ...(stack?.frameworks || []),
    stack?.hasDockerfile ? 'docker' : '',
    stack?.hasCompose ? 'compose solohost' : '',
  ]
    .join(' ')
    .toLowerCase();
  if (!tokens.trim()) return [];
  const scored = [];
  for (const skill of BUILTIN_SKILLS) {
    const hits = skill.triggers.filter((t) => tokens.includes(t)).length;
    if (hits > 0) scored.push({ skill, hits });
  }
  return scored
    .sort((a, b) => b.hits - a.hits)
    .slice(0, Math.max(1, maxSkills))
    .map(({ skill }) => ({ id: skill.id, guidance: skill.guidance }));
}

/**
 * Build a concise structured project context snapshot reusing getProjectIndex().
 */
export async function buildProjectContextSnapshot(sourceDir, { prompt = '' } = {}) {
  const index = await getProjectIndex(sourceDir);
  const rules = await loadProjectRules(sourceDir);
  const skills = matchSkillsForTask({ stack: index.stack, prompt });
  return {
    sourceHash: index.sourceHash,
    fileCount: index.fileCount,
    totalLines: index.totalLines,
    stack: index.stack,
    theme: index.theme,
    served: {
      entryPoint: index.served?.entryPoint || null,
      staticDirs: index.served?.staticDirs || [],
      htmlChains: (index.served?.htmlChains || []).slice(0, 5),
    },
    topDirectories: (index.topDirectories || []).slice(0, 10),
    rules: rules.map((r) => ({ path: r.path, truncated: r.truncated, chars: r.content.length })),
    rulesContent: rules,
    skills,
  };
}

/** Render project rules + matched on-demand skills into a short prompt block. */
export function formatContextHintsBlock(snapshot) {
  const parts = [];
  if (snapshot?.rulesContent?.length) {
    parts.push(
      'PROJECT RULES (from repository):',
      ...snapshot.rulesContent.map((r) => `--- ${r.path} ---\n${r.content}`),
    );
  }
  if (snapshot?.skills?.length) {
    parts.push(
      'RELEVANT SKILLS:',
      ...snapshot.skills.map((s) => `- [${s.id}] ${s.guidance}`),
    );
  }
  return parts.join('\n');
}
