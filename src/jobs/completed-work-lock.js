/**
 * Completed Work Lock — preserve finished Plan deliverables across repair/improve cycles.
 * Prevents AI "fixes" from deleting gallery images, seed data, UI sections, or API routes
 * that already passed acceptance for a locked plan step.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const LOCK_FILE = 'completed-work-lock.json';

const ASSET_GLOBS = [
  /^public\/images\//i,
  /^public\/assets\//i,
  /^public\/uploads\//i,
  /\.(png|jpe?g|gif|webp|svg|ico)$/i,
];

const SENSITIVE_PATTERNS = [
  /seedPhotos|seedData|imageUrl|INSERT INTO photos|INSERT INTO .*image/i,
  /galleryGrid|loadGallery|\/api\/photos|\/api\/works/i,
  /express\.static|app\.get\(['"]\/api\//i,
];

export function isAssetPath(rel = '') {
  const n = String(rel || '').replace(/\\/g, '/');
  return ASSET_GLOBS.some((re) => re.test(n));
}

export function defaultLock() {
  return {
    version: 1,
    updatedAt: null,
    lockedSteps: [],
    protectedPaths: [],
    protectedFeatures: [],
    protectedApiRoutes: [],
    notes: [],
  };
}

export async function readWorkLock(projectRoot) {
  const file = path.join(projectRoot, 'metadata', LOCK_FILE);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const data = JSON.parse(raw);
    return { ...defaultLock(), ...data, lockedSteps: data.lockedSteps || [], protectedPaths: data.protectedPaths || [] };
  } catch {
    return defaultLock();
  }
}

export async function writeWorkLock(projectRoot, lock) {
  const dir = path.join(projectRoot, 'metadata');
  await fs.mkdir(dir, { recursive: true });
  const next = { ...defaultLock(), ...lock, updatedAt: new Date().toISOString() };
  await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/**
 * Merge acceptance / plan-step completion into the lock file.
 * Call after a plan step or improve cycle passes verification.
 */
export async function lockCompletedDeliverables(projectRoot, {
  stepId = null,
  stepTitle = '',
  paths = [],
  features = [],
  apiRoutes = [],
  note = '',
} = {}) {
  const lock = await readWorkLock(projectRoot);
  const pathSet = new Set(lock.protectedPaths || []);
  for (const p of paths || []) {
    const rel = String(p || '').replace(/\\/g, '/').replace(/^\.?\/+/, '');
    if (rel) pathSet.add(rel);
  }
  const featSet = new Set(lock.protectedFeatures || []);
  for (const f of features || []) if (f) featSet.add(String(f).slice(0, 120));
  const apiSet = new Set(lock.protectedApiRoutes || []);
  for (const r of apiRoutes || []) if (r) apiSet.add(String(r).slice(0, 80));

  if (stepId || stepTitle) {
    const id = String(stepId || stepTitle).slice(0, 80);
    const existing = (lock.lockedSteps || []).find((s) => s.id === id);
    const entry = {
      id,
      title: String(stepTitle || id).slice(0, 160),
      paths: [...pathSet].slice(-40),
      at: new Date().toISOString(),
      note: String(note || '').slice(0, 300),
    };
    if (existing) Object.assign(existing, entry);
    else lock.lockedSteps = [...(lock.lockedSteps || []), entry].slice(-40);
  }

  lock.protectedPaths = [...pathSet].slice(-80);
  lock.protectedFeatures = [...featSet].slice(-40);
  lock.protectedApiRoutes = [...apiSet].slice(-40);
  if (note) lock.notes = [...(lock.notes || []), { at: new Date().toISOString(), text: String(note).slice(0, 300) }].slice(-20);
  return writeWorkLock(projectRoot, lock);
}

/** Build a short prompt block so repair AI respects locked work. */
export function formatWorkLockForPrompt(lock, { maxChars = 1800 } = {}) {
  if (!lock || (!(lock.protectedPaths || []).length && !(lock.lockedSteps || []).length)) {
    return '';
  }
  const lines = [
    'COMPLETED-WORK LOCK + PLAN ADHERENCE (do NOT undo these):',
    '- Stick to the current Plan step goal. Reuse verified workspace files; do not re-implement finished steps.',
    '- Surgical fixes only: change the minimum lines needed for the reported error. Prefer patch over rewrite.',
    '- NEVER delete, empty, or replace gallery images, seed photo rows, imageUrl values, or public/images/* assets that already work.',
    '- NEVER rewrite whole UI files to fix an API path / JSON parse error — fix the route or fetch URL only.',
    '- If error is `Unexpected token \'<\', "<!DOCTYPE"` on an API call: ensure the route returns JSON (API registered before SPA fallback), keep existing UI and seeds.',
    '- If the Plan itself caused the bug: adjust only the failing step (targets/acceptance) — do not discard completed steps or wipe the workspace.',
    '- Isolated sandbox files that already passed checks are the preferred base; merge minimal deltas, never start from empty templates.',
  ];
  if ((lock.protectedApiRoutes || []).length) {
    lines.push(`- Protected API routes: ${lock.protectedApiRoutes.slice(0, 12).join(', ')}`);
  }
  if ((lock.protectedFeatures || []).length) {
    lines.push(`- Protected features: ${lock.protectedFeatures.slice(0, 10).join('; ')}`);
  }
  if ((lock.protectedPaths || []).length) {
    lines.push(`- Protected paths: ${lock.protectedPaths.slice(0, 20).join(', ')}`);
  }
  if ((lock.lockedSteps || []).length) {
    const recent = lock.lockedSteps.slice(-6).map((s) => `  • ${s.title || s.id}`).join('\n');
    lines.push('- Locked plan steps:\n' + recent);
  }
  const text = lines.join('\n');
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text;
}

/** Filter a proposed file patch list — flag deletions of protected assets. */
export function auditPatchAgainstLock(lock, patchFiles = []) {
  const protectedSet = new Set((lock?.protectedPaths || []).map((p) => String(p).replace(/\\/g, '/')));
  const warnings = [];
  const blocked = [];
  for (const f of patchFiles || []) {
    const rel = String(f.path || f.file || '').replace(/\\/g, '/');
    const action = String(f.action || f.op || 'edit').toLowerCase();
    const content = String(f.content || f.newContent || '');
    if (isAssetPath(rel) && (action === 'delete' || content.trim() === '')) {
      blocked.push({ path: rel, reason: 'protected asset deletion' });
    }
    if (protectedSet.has(rel) && (action === 'delete' || action === 'replace_all')) {
      warnings.push({ path: rel, reason: 'full replace of locked path' });
    }
    if (SENSITIVE_PATTERNS.some((re) => re.test(content)) === false && action === 'delete' && /seed|gallery|photo/i.test(rel)) {
      warnings.push({ path: rel, reason: 'gallery-related path deletion' });
    }
  }
  return { ok: blocked.length === 0, blocked, warnings };
}

export default {
  readWorkLock,
  writeWorkLock,
  lockCompletedDeliverables,
  formatWorkLockForPrompt,
  auditPatchAgainstLock,
  isAssetPath,
};
