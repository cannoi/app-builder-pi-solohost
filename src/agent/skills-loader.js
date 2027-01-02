/**
 * Standards-aligned Agent Skills discovery and true two-phase progressive loader.
 * Phase 1: Parses full YAML frontmatter metadata (via `yaml` package) + safe sibling resource inventory only.
 * Phase 2: Scores candidates strictly against user prompt + detected project stack
 *          (never self-matching skill descriptions).
 * Phase 3: Reads full SKILL.md instruction bodies ONLY for selected top skills,
 *          supports lazy loading of references/ and assets/ (never scripts),
 *          and never executes scripts from any skill.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { redactText } from '../engineering/redact.js';

const MAX_SKILL_FILE_BYTES = 64 * 1024;
const MAX_RESOURCE_FILE_BYTES = 64 * 1024;
const MAX_FRONTMATTER_READ_BYTES = 8192;
const MAX_SKILLS = 5;
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_RESOURCE_BUCKETS = new Set(['references', 'assets']);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'use', 'when', 'this', 'that', 'from', 'into',
  'your', 'you', 'are', 'app', 'apps', 'application', 'project', 'code', 'file',
  'files', 'build', 'create', 'make', 'add', 'update', 'fix', 'help', 'using',
  'how', 'what', 'only', 'just', 'must', 'should', 'can', 'will', 'all', 'new',
  'cho', 'voi', 'cua', 'cac', 'nhung', 'mot', 'lam', 'tao', 'ung', 'dung', 'sua',
  'them', 'moi', 'du', 'an', 'va', 'khi', 'nay', 'do', 'trong', 'hay', 'giup',
]);

export function normalizeSkillText(input = '') {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function tokenizeKeywords(input = '') {
  const norm = normalizeSkillText(input);
  const raw = norm.split(/[^a-z0-9+#.-]+/).filter(Boolean);
  return raw.filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));
}

function parseFrontmatterOnly(raw, { includeBody = true } = {}) {
  const text = String(raw || '');
  if (!text.startsWith('---')) return { ok: false, reason: 'missing_yaml_frontmatter' };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { ok: false, reason: 'unterminated_yaml_frontmatter' };
  const header = text.slice(3, end).replace(/^\r?\n/, '');
  let fields;
  try {
    fields = YAML.parse(header, { schema: 'core', uniqueKeys: true });
  } catch {
    return { ok: false, reason: 'invalid_yaml_frontmatter' };
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return { ok: false, reason: 'invalid_yaml_frontmatter' };
  }
  const name = String(fields.name || '').trim();
  const description = String(fields.description || '').trim();
  if (!NAME_RE.test(name) || name.length > 64) return { ok: false, reason: 'invalid_skill_name' };
  if (!description || description.length > 1024) return { ok: false, reason: 'invalid_skill_description' };
  const triggers = Array.isArray(fields.triggers)
    ? fields.triggers.map((t) => String(t || '').trim()).filter(Boolean).join(' ')
    : String(fields.triggers || '').trim();
  return {
    ok: true,
    metadata: {
      name,
      description,
      license: fields.license ? String(fields.license) : null,
      compatibility: fields.compatibility ? String(fields.compatibility) : null,
      triggers,
      metadata: (fields.metadata && typeof fields.metadata === 'object' && !Array.isArray(fields.metadata))
        ? fields.metadata
        : null,
    },
    ...(includeBody ? { body: text.slice(end + 4).replace(/^\r?\n/, '') } : {}),
  };
}

async function readHeadForFrontmatter(filePath) {
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(MAX_FRONTMATTER_READ_BYTES);
    const { bytesRead } = await fh.read(buf, 0, MAX_FRONTMATTER_READ_BYTES, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

async function listSafeSkillResources(skillDirReal) {
  const buckets = ['scripts', 'references', 'assets'];
  const found = {};
  for (const sub of buckets) {
    const subDir = path.join(skillDirReal, sub);
    try {
      const lst = await fs.lstat(subDir);
      if (!lst.isDirectory() || lst.isSymbolicLink()) continue;
      const entries = await fs.readdir(subDir, { withFileTypes: true });
      const files = entries
        .filter((e) => e.isFile() && !e.isSymbolicLink())
        .map((e) => e.name)
        .sort()
        .slice(0, 20);
      if (files.length) found[sub] = files;
    } catch { /* subdir absent */ }
  }
  return found;
}

/**
 * Lazily read a single safe skill resource file from references/ or assets/.
 * Refuses scripts/, symlinks, path traversal, and oversized files.
 */
export async function readSkillResource(skill, bucket, filename) {
  if (!skill || typeof skill.path !== 'string') {
    return { ok: false, reason: 'invalid_skill' };
  }
  if (!SAFE_RESOURCE_BUCKETS.has(String(bucket || ''))) {
    return { ok: false, reason: 'resource_bucket_forbidden' };
  }
  const safeName = String(filename || '').trim();
  if (!safeName || safeName.includes('/') || safeName.includes('\\') || safeName.includes('..')) {
    return { ok: false, reason: 'invalid_resource_filename' };
  }
  try {
    const skillDirReal = await fs.realpath(path.dirname(skill.path));
    const bucketReal = await fs.realpath(path.join(skillDirReal, bucket));
    if (!bucketReal.startsWith(skillDirReal + path.sep)) {
      return { ok: false, reason: 'resource_escape_blocked' };
    }
    const target = path.join(bucketReal, safeName);
    const lst = await fs.lstat(target);
    if (!lst.isFile() || lst.isSymbolicLink() || lst.size > MAX_RESOURCE_FILE_BYTES) {
      return { ok: false, reason: 'resource_not_allowed' };
    }
    const targetReal = await fs.realpath(target);
    if (!targetReal.startsWith(bucketReal + path.sep)) {
      return { ok: false, reason: 'resource_escape_blocked' };
    }
    const content = await fs.readFile(targetReal, 'utf8');
    return {
      ok: true,
      skill: skill.name,
      bucket,
      filename: safeName,
      content: redactText(content),
    };
  } catch {
    return { ok: false, reason: 'resource_not_found' };
  }
}

async function discoverSkillMetadata(root, source) {
  const out = [];
  let rootReal;
  try { rootReal = await fs.realpath(root); } catch { return out; }
  let dirs = [];
  try { dirs = await fs.readdir(rootReal, { withFileTypes: true }); } catch { return out; }
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    const skillDir = path.join(rootReal, dir.name);
    const skillPath = path.join(skillDir, 'SKILL.md');
    try {
      const st = await fs.lstat(skillPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_SKILL_FILE_BYTES) continue;
      const real = await fs.realpath(skillPath);
      if (!real.startsWith(rootReal + path.sep)) continue;
      const head = await readHeadForFrontmatter(real);
      const parsed = parseFrontmatterOnly(head, { includeBody: false });
      if (!parsed.ok || parsed.metadata.name !== dir.name) continue;
      const skillDirReal = path.dirname(real);
      const discoveredResources = await listSafeSkillResources(skillDirReal);
      out.push({
        ...parsed.metadata,
        path: real,
        source,
        discoveredResources,
      });
    } catch { /* ignore unsafe or unreadable skill */ }
  }
  return out;
}

function hasTokenMatch(hayTokens, hayNormalized, term) {
  if (hayTokens.has(term)) return true;
  if (term.length >= 4) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(hayNormalized);
  }
  return false;
}

function scoreSkill(skill, prompt, stack) {
  const hayNormalized = normalizeSkillText([
    prompt,
    ...(stack?.languages || []),
    ...(stack?.frameworks || []),
    stack?.hasDockerfile ? 'docker container' : '',
    stack?.hasCompose ? 'compose solohost' : '',
  ].join(' '));
  if (!hayNormalized.trim()) return 0;

  const hayTokens = new Set(tokenizeKeywords(hayNormalized));
  if (hayTokens.size === 0) return 0;

  const nameTerms = new Set(tokenizeKeywords(skill.name.replace(/-/g, ' ')));
  const triggerTerms = new Set(tokenizeKeywords(skill.triggers || ''));
  const descTerms = new Set(tokenizeKeywords(skill.description));

  let score = 0;
  let hits = 0;
  for (const term of nameTerms) {
    if (hasTokenMatch(hayTokens, hayNormalized, term)) {
      score += Math.min(term.length, 12) * 2;
      hits += 1;
    }
  }
  for (const term of triggerTerms) {
    if (hasTokenMatch(hayTokens, hayNormalized, term)) {
      score += Math.min(term.length, 12) * 2;
      hits += 1;
    }
  }
  for (const term of descTerms) {
    if (nameTerms.has(term) || triggerTerms.has(term)) continue;
    if (hasTokenMatch(hayTokens, hayNormalized, term)) {
      score += Math.min(term.length, 12);
      hits += 1;
    }
  }
  if (hits === 0) return 0;
  return score;
}

/** Return lightweight catalog ({name, description, source, trusted}) for AI-driven skill selection (P1.2). */
export async function listSkillCatalog({ sourceDir = null, packageRoot = process.cwd() } = {}) {
  const roots = [{ path: path.join(packageRoot, 'skills'), source: 'package' }];
  if (sourceDir) roots.push({ path: path.join(sourceDir, '.agents', 'skills'), source: 'project' });
  const all = [];
  for (const root of roots) all.push(...await discoverSkillMetadata(root.path, root.source));
  const unique = new Map();
  for (const s of all) if (!unique.has(s.name)) unique.set(s.name, s);
  return [...unique.values()].map((s) => ({
    name: s.name,
    description: s.description,
    source: s.source,
    trusted: s.source === 'package',
    resourceFiles: s.discoveredResources,
  }));
}

/** Discover metadata first, select by AI-provided names or fallback stack/prompt score, and load bodies ONLY for selected skills. */
export async function loadAgentSkillsForTask({ sourceDir = null, prompt = '', stack = null, packageRoot = process.cwd(), maxSkills = 3, selectedNames = null } = {}) {
  const roots = [{ path: path.join(packageRoot, 'skills'), source: 'package' }];
  if (sourceDir) roots.push({ path: path.join(sourceDir, '.agents', 'skills'), source: 'project' });
  const all = [];
  for (const root of roots) all.push(...await discoverSkillMetadata(root.path, root.source));
  const unique = new Map();
  for (const s of all) if (!unique.has(s.name)) unique.set(s.name, s);

  const cap = Math.max(1, Math.min(MAX_SKILLS, Number(maxSkills) || 3));
  let selected;
  if (Array.isArray(selectedNames) && selectedNames.length > 0) {
    selected = selectedNames
      .map((n) => unique.get(String(n || '').trim()))
      .filter(Boolean)
      .slice(0, cap)
      .map((s) => ({ ...s, score: 100 }));
  } else {
    selected = [...unique.values()]
      .map((s) => ({ ...s, score: scoreSkill(s, String(prompt || ''), stack) }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .slice(0, cap);
  }

  const loaded = [];
  for (const s of selected) {
    try {
      const raw = await fs.readFile(s.path, 'utf8');
      const parsed = parseFrontmatterOnly(raw, { includeBody: true });
      if (!parsed.ok) continue;
      loaded.push({
        id: s.name,
        name: s.name,
        description: s.description,
        path: s.path,
        source: s.source,
        trusted: s.source === 'package',
        score: s.score,
        instructions: redactText(parsed.body).slice(0, 12_000),
        truncated: parsed.body.length > 12_000,
        resources: ['scripts', 'references', 'assets'],
        resourceFiles: s.discoveredResources,
      });
    } catch { /* unreadable */ }
  }
  return loaded;
}

export { parseFrontmatterOnly as parseAgentSkillFrontmatter };
