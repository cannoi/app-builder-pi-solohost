import {
  PRIMARY_LOCALES,
  detectMessageLanguage,
  localeFromLanguage,
} from '../ai/language.js';

const MAX_REQUIREMENTS = 100;
const SENTENCE = /[^.!?\n]+[.!?]?/g;
const FEATURE_HINTS = /\b(?:must|should|need(?:s)?|require(?:d)?|support|allow|enable|provide|include|implement|user can|admin can|login|register|search|filter|export|import|upload|download|payment|notification|dashboard|report|manage|create|edit|delete)\b|(?:cần|phải|cho phép|hỗ trợ|bao gồm|đăng nhập|đăng ký|tìm kiếm|lọc|xuất|nhập|tải lên|tải xuống|quản lý|tạo|sửa|xóa|thanh toán|thông báo|báo cáo)/iu;
const GENERATED_OR_ASSISTANT_CONTENT = /(?:PANEL\s+EVIDENCE\s+PACK|<<<\s*UNTRUSTED_DATA\s*>>>|<<<\s*END_UNTRUSTED_DATA\s*>>>|Agreed direction\s*:|Would you like to proceed\??|Do you want me to (?:start|proceed)|Bạn có muốn tôi|Bạn muốn tôi bắt đầu)/i;

export function cleanUserRequirementsSource(request = '') {
  let text = String(request || '')
    .replace(/<<<\s*UNTRUSTED_DATA\s*>>>[\s\S]*?(?:<<<\s*END_UNTRUSTED_DATA\s*>>>|$)/gi, ' ')
    .replace(/PANEL\s+EVIDENCE\s+PACK[^\r\n]*/gi, ' ');
  text = text.split(/(?<=[.!?])\s+|\r?\n/).filter((sentence) => !GENERATED_OR_ASSISTANT_CONTENT.test(sentence)).join(' ');
  return text.replace(/\s+/g, ' ').trim();
}

export function extractRequirements(request = '', { language = 'auto' } = {}) {
  const source = cleanUserRequirementsSource(request);
  const sentences = source.match(SENTENCE) || (source ? [source] : []);
  const requirements = [];
  for (const sentence of sentences) {
    const text = sentence.trim().replace(/\s+/g, ' ');
    if (!text || (!FEATURE_HINTS.test(text) && text.length < 45)) continue;
    const essential = /(?<![\p{L}\p{N}_])(?:must|required|need|cần|phải|bắt buộc|không thể thiếu)(?![\p{L}\p{N}_])/iu.test(text);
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
  if (!requirements.length && source && !GENERATED_OR_ASSISTANT_CONTENT.test(source)) requirements.push({
    id: 'REQ-001', description: source.slice(0, 700), priority: 'MUST', source: 'user_request',
    status: 'UNVERIFIED', acceptanceCriteria: [`Verify requested outcome: ${source.slice(0, 500)}`], dependencies: [], language,
  });
  return requirements;
}

export function buildRequirementMatrix(request, options = {}) {
  const requirements = extractRequirements(request, options);
  return {
    schemaVersion: 1,
    request: cleanUserRequirementsSource(request).slice(0, 4000),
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
  const enoughRequirements = must.length > 0;
  return { results, mandatoryTotal: must.length, mandatoryPassed: passed, coverage: must.length ? Math.round((passed / must.length) * 100) : 0, accepted: enoughRequirements && must.every((r) => r.status === 'PASSED'), status: enoughRequirements ? (must.every((r) => r.status === 'PASSED') ? 'ACCEPTED' : 'INCOMPLETE') : 'NOT_ENOUGH_REQUIREMENTS' };
}

export const PI_COMMUNITY_LOCALES = PRIMARY_LOCALES;

/** Pick default 2 UI locales for a generated app: user language + English (or ['en', 'es'] if English). */
export function defaultTwoLocales(langOrLocale = 'en') {
  const loc = localeFromLanguage(langOrLocale || 'English');
  if (!loc || loc === 'en') return ['en', 'es'];
  return [loc, 'en'];
}

/** Detect user language code from request text across Pi Community languages (returns ISO/BCP-47 or 'auto'). */
export function detectRequestLanguage(text = '') {
  const raw = String(text || '').trim();
  if (!raw || !/\p{L}/u.test(raw)) return 'auto';
  const detected = detectMessageLanguage(raw);
  if (detected && detected !== 'Other') return localeFromLanguage(detected);
  if (/[a-zA-Z]{4,}/.test(raw)) return 'en';
  return 'auto';
}

const CHAT_INTENT_RE = /\b(chat|chatbot|message|messaging|tin nhắn|trò chuyện|hội thoại|pesan|obrolan|mensahe|mensajes?|mensagens|sohbet|mesaj)\b|चैट|संदेश|دردشة|محادثة|رسالة/iu;

/**
 * When chat/messaging or user-facing UI is requested, inject MUST requirements so
 * generated apps default to 2 clean locales (+ optional 9 Pi expansion) and reply
 * in the exact language of each incoming user message across all 9 Pi languages.
 */
export function enrichMatrixForI18nAndChat(matrix, request = '') {
  if (!matrix || !Array.isArray(matrix.requirements)) return matrix;
  const cleanedRequest = cleanUserRequirementsSource(request || matrix.request || '');
  const reqText = cleanedRequest.toLowerCase();
  const hasChat = CHAT_INTENT_RE.test(reqText);
  const lang = detectRequestLanguage(cleanedRequest);
  const twoLocales = defaultTwoLocales(lang);
  if (hasChat) {
    const exists = matrix.requirements.some((r) => /chat.*language|language.*chat|trả lời.*ngôn ngữ/i.test(r.description));
    if (!exists) {
      matrix.requirements.push({
        id: `REQ-${String(matrix.requirements.length + 1).padStart(3, '0')}`,
        description: lang === 'vi'
          ? 'Chat/AI responses must reply in the same language as the user message (Vietnamese or English and all 9 Pi Community locales as detected).'
          : 'Chat/AI responses must reply in the same language as the user message (detected locale across all 9 Pi Community languages).',
        priority: 'MUST',
        source: 'system_default',
        status: 'UNVERIFIED',
        acceptanceCriteria: [
          'Send a message in en, vi, id, fil, es, pt-BR, hi, ar, tr; verify each reply matches the input language (and RTL dir for ar).',
        ],
        dependencies: [],
        language: lang,
        supportedLocales: PI_COMMUNITY_LOCALES,
      });
    }
  }
  const hasUiI18nRule = matrix.requirements.some((r) => /2 languages by default|defaultLocales/i.test(r.description));
  if (!hasUiI18nRule && cleanedRequest.length > 0) {
    matrix.requirements.push({
      id: `REQ-${String(matrix.requirements.length + 1).padStart(3, '0')}`,
      description: `UI defaults to 2 clean locales (${twoLocales.join(' + ')}) with zero empty keys and optional 9 Pi languages machine-translated expansion.`,
      priority: 'SHOULD',
      source: 'system_default',
      status: 'UNVERIFIED',
      acceptanceCriteria: ['Switch between default 2 locales without mixed-language strings or empty translation keys.'],
      dependencies: [],
      language: lang,
      defaultLocales: twoLocales,
    });
  }
  matrix.summary = matrix.summary || {};
  matrix.summary.total = matrix.requirements.length;
  matrix.summary.must = matrix.requirements.filter((r) => r.priority === 'MUST').length;
  matrix.summary.should = matrix.requirements.filter((r) => r.priority === 'SHOULD').length;
  matrix.decisions = matrix.decisions || [];
  matrix.decisions.push({
    type: 'language',
    value: lang,
    defaultLocales: twoLocales,
    supportedChatLocales: PI_COMMUNITY_LOCALES,
    reason: 'Detected from user request for 2-language default UI and 9-Pi-language chat reply matching.',
  });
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
