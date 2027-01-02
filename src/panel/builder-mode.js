const REPAIR_INTENT = /(?:^|[\s,.;:!?])(?:diagnose|debug|fix|repair|bug|error|broken|lỗi|sửa|chẩn\s+đoán|hỏng)(?=$|[\s,.;:!?])/iu;
const WRAPPER_PREFIX_RE = /^(?:Sửa\s+nhanh|Cập\s+nhật\s+nhanh|Quick\s+fix|Quick\s+update)\s*:\s*/iu;

function cleanTaskText(v = '') {
  return String(v || '')
    .replace(WRAPPER_PREFIX_RE, '')
    .replace(/^Apply\s+the\s+targeted\s+fix\s+grounded\s+in\s+AI\s+Panel\s+evidence:\s*/i, '')
    .trim();
}

export function builderModeForMissionTask({ missionTitle = '', task = {}, attempt = 1 } = {}) {
  const spec = task.spec || {};
  const kind = String(spec.kind || '').toLowerCase();
  if (kind === 'verify' && Number(attempt) <= 1 && spec.repairMode !== true) return 'IMPLEMENT';
  if (Number(attempt) > 1 || spec.repairMode === true || kind === 'repair' || kind === 'micro_fix') return 'DIAGNOSE_AND_FIX';
  const rawGoal = String(spec.displayGoal || '').trim() || cleanTaskText(spec.goal);
  const text = [cleanTaskText(missionTitle), cleanTaskText(task.title), rawGoal].filter(Boolean).join('\n');
  return REPAIR_INTENT.test(text) ? 'DIAGNOSE_AND_FIX' : 'IMPLEMENT';
}

export function isMissionVerificationTask(specKind, builderMode) {
  return String(specKind || '').toLowerCase() === 'verify'
    && builderMode !== 'DIAGNOSE_AND_FIX';
}
