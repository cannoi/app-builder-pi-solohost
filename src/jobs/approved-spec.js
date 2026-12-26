/**
 * Approved Plan -> Single Executable Spec & Compact State Snapshot (Phase 1 & 2).
 * Turns the user-approved AI Coordinator plan into a structured contract used directly
 * by the build pipeline so we NEVER waste a second redundant analysis/planning AI call.
 */
import path from 'node:path';

const FILE_PATH_RE = /(?:^|[\s`"'(])((?:public|src|server|routes|db|api|lib|styles|scripts|tests)\/[a-zA-Z0-9._\-/]+\.[a-zA-Z0-9]{1,8}|(?:package\.json|server\.js|index\.html|Dockerfile))/g;

function cleanLine(s) {
  return String(s || '')
    .replace(/^\s*[-*•]\s*/, '')
    .replace(/^\s*\d+[.)]\s*/, '')
    .replace(/\*\*/g, '')
    .trim();
}

export function parseApprovedPlanSpec(approvedPlanText = '', idea = '') {
  const text = String(approvedPlanText || '').trim();
  const baseIdea = String(idea || '').trim().slice(0, 1200);
  if (!text) {
    return {
      source: 'none',
      appIdea: baseIdea,
      summary: baseIdea.slice(0, 240),
      steps: [],
      targetFiles: [],
      acceptedAt: new Date().toISOString(),
    };
  }

  // 1) Support optional fenced JSON spec block inside the approved plan.
  const jsonMatch = text.match(/```json\s*([\s\S]*?)```/i);
  if (jsonMatch?.[1]) {
    try {
      const parsed = JSON.parse(jsonMatch[1]);
      if (parsed && typeof parsed === 'object') {
        const steps = (Array.isArray(parsed.steps || parsed.tasks) ? (parsed.steps || parsed.tasks) : [])
          .map((s) => (typeof s === 'string' ? cleanLine(s) : cleanLine(s?.title || s?.goal || '')))
          .filter((s) => s.length >= 4)
          .slice(0, 10);
        const targetFiles = (Array.isArray(parsed.targetFiles || parsed.files) ? (parsed.targetFiles || parsed.files) : [])
          .map((f) => String(f || '').trim())
          .filter(Boolean)
          .slice(0, 16);
        return {
          source: 'approved-plan-json',
          appIdea: baseIdea,
          summary: cleanLine(parsed.summary || baseIdea).slice(0, 280),
          steps,
          targetFiles,
          designDirection: parsed.designDirection ? String(parsed.designDirection).slice(0, 240) : '',
          acceptedAt: new Date().toISOString(),
        };
      }
    } catch { /* fall through to text parsing */ }
  }

  // 2) Extract numbered/bulleted steps & target files from plain-language Coordinator plan.
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const steps = [];
  const fileSet = new Set();

  for (const line of lines) {
    if (/^(?:\d+[.)]\s+|[-*•]\s+)/.test(line)) {
      const cleaned = cleanLine(line);
      if (cleaned.length >= 8 && cleaned.length <= 240 && !/^(?:ghi chú|rủi ro|lưu ý|note|risk)/i.test(cleaned)) {
        steps.push(cleaned);
      }
    }
    let m;
    FILE_PATH_RE.lastIndex = 0;
    while ((m = FILE_PATH_RE.exec(line)) !== null) {
      if (m[1]) fileSet.add(m[1]);
    }
  }

  const summary = (lines.find((l) => l.length >= 12 && !/^#/.test(l)) || baseIdea).slice(0, 280);
  return {
    source: 'approved-plan-text',
    appIdea: baseIdea,
    summary,
    steps: steps.slice(0, 8),
    targetFiles: [...fileSet].slice(0, 16),
    designDirection: '',
    acceptedAt: new Date().toISOString(),
  };
}

/**
 * Compact, token-budgeted representation of the approved plan contract (<= 1,400 chars).
 */
export function formatApprovedSpecBlock(spec) {
  if (!spec || (!spec.steps?.length && !spec.targetFiles?.length)) return '';
  const parts = ['APPROVED EXECUTABLE PLAN (implement strictly, do NOT replan from scratch):'];
  if (spec.summary) parts.push(`Goal: ${String(spec.summary).slice(0, 240)}`);
  if (spec.steps?.length) {
    parts.push('Steps:');
    spec.steps.slice(0, 8).forEach((st, i) => parts.push(`${i + 1}. ${String(st).slice(0, 180)}`));
  }
  if (spec.targetFiles?.length) {
    parts.push(`Target files: ${spec.targetFiles.slice(0, 12).join(', ')}`);
  }
  if (spec.designDirection) {
    parts.push(`Design direction: ${String(spec.designDirection).slice(0, 200)}`);
  }
  return parts.join('\n').slice(0, 1400);
}

/**
 * Compact structured state snapshot replacing bloated conversation history between tasks.
 */
export function buildTaskStateSnapshot({
  project = null,
  spec = null,
  phase = 'build',
  completedSteps = [],
  failedAttempts = [],
  lockedFiles = [],
  recentError = '',
} = {}) {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    projectId: project?.id || null,
    phase: String(phase || 'build').slice(0, 40),
    goal: String(spec?.summary || project?.idea || '').slice(0, 260),
    totalSteps: Array.isArray(spec?.steps) ? spec.steps.length : 0,
    completedSteps: (Array.isArray(completedSteps) ? completedSteps : []).slice(-10).map((s) => String(s).slice(0, 140)),
    targetFiles: (Array.isArray(spec?.targetFiles) ? spec.targetFiles : []).slice(0, 14),
    lockedFiles: (Array.isArray(lockedFiles) ? lockedFiles : []).slice(0, 14),
    failedAttempts: (Array.isArray(failedAttempts) ? failedAttempts : []).slice(-6).map((a) => String(a).slice(0, 160)),
    recentError: String(recentError || '').slice(0, 320),
  };
}

export async function saveStateSnapshot(projects, project, snapshot) {
  if (!projects?.saveMetadata || !project || !snapshot) return null;
  await projects.saveMetadata(project, 'state-snapshot.json', snapshot).catch(() => {});
  return path.join(project.slug || '', 'metadata', 'state-snapshot.json');
}
