const MAX_REQUIREMENTS = 100;
const SENTENCE = /[^.!?\n]+[.!?]?/g;
const FEATURE_HINTS = /\b(?:must|should|need(?:s)?|require(?:d)?|support|allow|enable|provide|include|implement|user can|admin can|login|register|search|filter|export|import|upload|download|payment|notification|dashboard|report|manage|create|edit|delete)\b|(?:cần|phải|cho phép|hỗ trợ|bao gồm|đăng nhập|đăng ký|tìm kiếm|lọc|xuất|nhập|tải lên|tải xuống|quản lý|tạo|sửa|xóa|thanh toán|thông báo|báo cáo)/iu;

export function extractRequirements(request = '', { language = 'auto' } = {}) {
  const source = String(request || '').trim();
  const sentences = source.match(SENTENCE) || (source ? [source] : []);
  const requirements = [];
  for (const sentence of sentences) {
    const text = sentence.trim().replace(/\s+/g, ' ');
    if (!text || (!FEATURE_HINTS.test(text) && text.length < 45)) continue;
    const essential = /\b(?:must|required|need|cần|phải|bắt buộc|không thể thiếu)\b/i.test(text);
    requirements.push({
      id: `REQ-${String(requirements.length + 1).padStart(3, '0')}`,
      description: text.slice(0, 700),
      priority: essential ? 'MUST' : 'SHOULD',
      source: 'user_request',
      status: 'UNVERIFIED',
      acceptanceCriteria: [`Verify: ${text.slice(0, 500)}`],
      dependencies: [],
      language,
    });
    if (requirements.length >= MAX_REQUIREMENTS) break;
  }
  if (!requirements.length && source) requirements.push({
    id: 'REQ-001', description: source.slice(0, 700), priority: 'MUST', source: 'user_request',
    status: 'UNVERIFIED', acceptanceCriteria: [`Verify requested outcome: ${source.slice(0, 500)}`], dependencies: [], language,
  });
  return requirements;
}

export function buildRequirementMatrix(request, options = {}) {
  const requirements = extractRequirements(request, options);
  return {
    schemaVersion: 1,
    request: String(request || '').slice(0, 4000),
    requirements,
    summary: { total: requirements.length, must: requirements.filter((r) => r.priority === 'MUST').length, should: requirements.filter((r) => r.priority === 'SHOULD').length },
    decisions: [],
    generatedAt: new Date().toISOString(),
  };
}

export function evaluateRequirementCoverage(matrix, evidence = []) {
  const rows = Array.isArray(matrix?.requirements) ? matrix.requirements : [];
  const byId = new Map((Array.isArray(evidence) ? evidence : []).filter((e) => e?.requirementId).map((e) => [e.requirementId, e]));
  const results = rows.map((r) => {
    const found = byId.get(r.id);
    const status = found?.status === 'PASS' ? 'PASSED' : found?.status === 'FAIL' ? 'FAILED' : found?.status === 'BLOCKED' ? 'BLOCKED' : 'NOT TESTED';
    return { id: r.id, priority: r.priority, description: r.description, status, evidence: found?.evidence || null };
  });
  const must = results.filter((r) => r.priority === 'MUST');
  const passed = must.filter((r) => r.status === 'PASSED').length;
  return { results, mandatoryTotal: must.length, mandatoryPassed: passed, coverage: must.length ? Math.round((passed / must.length) * 100) : 100, accepted: must.every((r) => r.status === 'PASSED') };
}

/** Detect user language from request text (EN/VI) for chat reply localization. */
export function detectRequestLanguage(text = '') {
  const t = String(text || '');
  const viMarkers = (t.match(/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/gi) || []).length;
  const viWords = (t.match(/\b(?:và|của|cho|với|không|được|cần|phải|ứng dụng|tạo|nâng cấp|phân tích)\b/gi) || []).length;
  if (viMarkers >= 3 || viWords >= 2) return 'vi';
  if (/[a-zA-Z]{4,}/.test(t)) return 'en';
  return 'auto';
}

/**
 * When chat/messaging is requested, inject a MUST requirement so generated apps
 * reply in the same language as the user message (EN/VI).
 */
export function enrichMatrixForI18nAndChat(matrix, request = '') {
  if (!matrix || !Array.isArray(matrix.requirements)) return matrix;
  const reqText = String(request || matrix.request || '').toLowerCase();
  const hasChat = /\b(chat|message|messaging|tin nhắn|trò chuyện|hội thoại)\b/i.test(reqText);
  const lang = detectRequestLanguage(request || matrix.request);
  if (hasChat) {
    const exists = matrix.requirements.some((r) => /chat.*language|language.*chat|trả lời.*ngôn ngữ/i.test(r.description));
    if (!exists) {
      matrix.requirements.push({
        id: `REQ-${String(matrix.requirements.length + 1).padStart(3, '0')}`,
        description: lang === 'vi'
          ? 'Chat/AI responses must reply in the same language as the user message (Vietnamese or English as detected).'
          : 'Chat/AI responses must reply in the same language as the user message (detected locale).',
        priority: 'MUST',
        source: 'system_default',
        status: 'UNVERIFIED',
        acceptanceCriteria: ['Send a message in EN and VI; verify response language matches input language.'],
        dependencies: [],
        language: lang,
      });
      matrix.summary = matrix.summary || {};
      matrix.summary.total = matrix.requirements.length;
      matrix.summary.must = matrix.requirements.filter((r) => r.priority === 'MUST').length;
    }
  }
  matrix.decisions = matrix.decisions || [];
  matrix.decisions.push({ type: 'language', value: lang, reason: 'Detected from user request for i18n and chat reply language.' });
  return matrix;
}

/**
 * P2: derive the MUST/SHOULD requirement matrix from the user idea and fold the
 * MUST rows (incl. the chat-reply-language rule) into plan.acceptance_checks so
 * the generator prompt ("satisfy plan.acceptance_checks") and verification see them.
 * Pure + non-throwing: returns the original plan on any problem.
 */
export function applyRequirementMatrixToPlan(plan, idea = '') {
  try {
    const base = plan && typeof plan === 'object' ? { ...plan } : {};
    const request = String(idea || base.idea || '').trim();
    if (!request) return { plan: base, matrix: null };
    const matrix = enrichMatrixForI18nAndChat(buildRequirementMatrix(request, { language: detectRequestLanguage(request) }), request);
    const existing = Array.isArray(base.acceptance_checks) ? base.acceptance_checks.map((x) => String(x?.text || x || '').trim()).filter(Boolean) : [];
    const seen = new Set(existing.map((x) => x.toLowerCase()));
    const added = [];
    for (const r of matrix.requirements) {
      if (r.priority !== 'MUST') continue;
      const text = `[${r.id}] ${r.description}`.slice(0, 300);
      if (seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      added.push(text);
      if (added.length >= 12) break;
    }
    base.acceptance_checks = [...existing, ...added].slice(0, 24);
    base.requirement_summary = matrix.summary;
    return { plan: base, matrix };
  } catch {
    return { plan, matrix: null };
  }
}
