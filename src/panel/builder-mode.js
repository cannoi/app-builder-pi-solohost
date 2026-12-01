const REPAIR_INTENT = /\b(diagnose|debug|fix|repair|bug|error)\b|lỗi|sửa|chẩn đoán/i;

export function builderModeForMissionTask({ missionTitle = '', task = {}, attempt = 1 } = {}) {
  const spec = task.spec || {};
  const kind = String(spec.kind || '').toLowerCase();
  if (kind === 'verify' && Number(attempt) <= 1 && spec.repairMode !== true) return 'IMPLEMENT';
  const text = [missionTitle, task.title, spec.goal].filter(Boolean).join('\n');
  return Number(attempt) > 1
    || spec.repairMode === true
    || kind === 'repair'
    || REPAIR_INTENT.test(text)
    ? 'DIAGNOSE_AND_FIX'
    : 'IMPLEMENT';
}

export function isMissionVerificationTask(specKind, builderMode) {
  return String(specKind || '').toLowerCase() === 'verify'
    && builderMode !== 'DIAGNOSE_AND_FIX';
}
