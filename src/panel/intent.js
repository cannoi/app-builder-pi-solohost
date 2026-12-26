/**
 * Pre-branch intent classifier for App Builder for Pi SoloHost v1.42 (P0.3).
 *
 * Classifies EVERY incoming chat message BEFORE planning, proposal acceptance,
 * or job execution — including when a draft plan is already awaiting approval.
 *
 * Canonical intents:
 *   - ASK     (HỎI / GIẢI THÍCH) — answer only, NEVER mutate plan or start jobs
 *   - CREATE  (TẠO)              — create a new app or new plan
 *   - EDIT    (SỬA)              — modify existing app or update pending plan in place
 *   - BUG     (BÁO LỖI)          — report error / broken behavior
 *   - APPROVE (DUYỆT)            — explicitly approve pending plan
 *   - CANCEL  (HỦY)              — cancel pending plan
 */

export const INTENTS = Object.freeze({
  ASK: 'ASK',
  CREATE: 'CREATE',
  EDIT: 'EDIT',
  BUG: 'BUG',
  APPROVE: 'APPROVE',
  CANCEL: 'CANCEL',
});

const CANCEL_RE = /^\s*(?:__CANCEL_MISSION__|cancel|abort|discard|never\s*mind|don'?t\s+build|stop\s+(?:the\s+)?plan|h[uủ]y(?:\s+k[eế]\s+ho[aạ]ch|\s+plan|\s+b[oỏ]|\s+đi)?|b[oỏ]\s+k[eế]\s+ho[aạ]ch|kh[oô]ng\s+t[aạ]o\s+n[uữ]a|batal(?:kan)?|jangan\s+buat|hapus\s+rencana|tidak\s+jadi)\b/iu;

const APPROVE_RE = /^\s*(?:__START_MISSION__|approve(?:d)?|proceed|go\s+ahead|confirm(?:ed)?|start\s+(?:now|building|mission)?|yes(?:,?\s*(?:please|go\s+ahead|build\s+it|do\s+it|start))?|ok(?:ay)?(?:,?\s*(?:build|start|go|proceed|l[aà]m\s+đi|b[aắ]t\s+đ[aầ]u|tri[eể]n\s+khai))?|duy[eệ]t(?:\s+plan|\s+k[eế]\s+ho[aạ]ch|\s+&\s*b[aắ]t\s+đ[aầ]u)?|đ[oồ]ng\s+[yý](?:\s+l[aà]m|\s+t[aạ]o|\s+b[aắ]t\s+đ[aầ]u)?|ch[oố]t(?:\s+lu[oô]n|\s+plan)?|l[aà]m\s+đi|t[aạ]o\s+đi|t[aạ]o\s+lu[oô]n|b[aắ]t\s+đ[aầ]u(?:\s+t[aạ]o|\s+l[aà]m)?|tri[eể]n\s+khai(?:\s+đi)?|setuju|mulai(?:\s+buat)?|buat\s+sekarang|lanjut(?:kan)?)[.!,\s]*$/iu;

// Explicit explanation / informational questions (MUST beat CREATE/EDIT even when a pending plan exists)
const ASK_STRONG_RE = /(?:l[aà]m\s+đ[uư][oợ]c\s+g[iì]|c[oó]\s+nh[uữ]ng\s+(?:t[ií]nh\s+n[aă]ng|ch[uứ]c\s+n[aă]ng|m[aà]n\s+h[iì]nh)\s+g[iì]|gi[aả]i\s+th[ií]ch(?:\s+cho\s+t[oô]i|\s+gi[uú]p|\s+r[oõ]|\s+l[aạ]i)?|n[oó]\s+l[aà]\s+g[iì]|d[uù]ng\s+(?:đ[eể]\s+l[aà]m\s+g[iì]|th[eế]\s+n[aà]o|nh[uư]\s+th[eế]\s+n[aà]o)|l[uư]u\s+d[uữ]\s+li[eệ]u\s+(?:[oở]\s+đ[aâ]u|nh[uư]\s+th[eế]\s+n[aà]o)|t[aạ]i\s+sao|v[iì]\s+sao|c[oó]\s+an\s+to[aà]n\s+kh[oô]ng|c[oó]\s+m[aấ]t\s+d[uữ]\s+li[eệ]u\s+kh[oô]ng|h[oỏ]i\s+ch[uú]t|cho\s+(?:t[oô]i\s+)?h[oỏ]i|what\s+can\s+(?:this|the)\s+app\s+do|what\s+does\s+(?:this|it|the\s+plan)\s+do|what\s+(?:is|are)\s+(?:this|the)\s+(?:app|plan|features?|screens?)|explain(?:\s+(?:this|the\s+plan|it|to\s+me))?|how\s+does\s+(?:this|it)\s+work|where\s+is\s+(?:my\s+)?data\s+stored|why\s+(?:did|is|does)|apa\s+(?:fungsi|yang\s+bisa\s+dilakukan)|bisa\s+apa\s+saja|jelaskan(?:\s+ke\s+saya|\s+rencana|\s+aplikasi)?|bagaimana\s+cara\s+kerja|data\s+disimpan\s+di\s+mana|kenapa|mengapa)/iu;

const ASK_PREFIX_RE = /^(?:what|why|how|where|when|who|which|explain|describe|summarize|tell\s+me\s+about|h[oỏ]i|gi[aả]i\s+th[ií]ch|m[oô]\s+t[aả]|t[oó]m\s+t[aắ]t|t[aạ]i\s+sao|v[iì]\s+sao|[oở]\s+đ[aâ]u|nh[uư]\s+th[eế]\s+n[aà]o|apa|kenapa|mengapa|bagaimana|jelaskan|bisa\s+jelaskan|tolong\s+jelaskan|ano|bakit|paano|qu[eé]|por\s+qu[eé]|c[oó]mo|explica|pourquoi|comment|explique|was|warum|wie|erkl[aä]re|อะไร|ทำไม|อย่างไร|什么|为什么|怎么|解释|何|なぜ|どうやって|説明|무엇|왜|어떻게|설명)(?=$|[\s,.;:!?-])/iu;

const IMPERATIVE_POLITE_EDIT_RE = /^(?:can|could|would|will|please|tolong|l[aà]m\s+[oơ]n|b[aạ]n\s+c[oó]\s+th[eể]|gi[uú]p\s+t[oô]i)\s+(?:you\s+)?(?:fix|change|add|remove|delete|rename|update|edit|modify|build|create|make|s[uử]a|th[eê]m|đ[oổ]i|x[oó]a|b[oỏ]|c[aậ]p\s+nh[aậ]t|t[aạ]o|l[aà]m|tambah|ubah|hapus|perbaiki|buat)(?=$|[\s,.;:!?])/iu;

const BUG_RE = /(?:^|[\s,.;:!?])(?:bug|error|broken|crash(?:ed|es|ing)?|fail(?:ed|s|ing)?|stuck|blocked|blank\s+screen|white\s+screen|not\s+working|doesn'?t\s+work|can'?t\s+(?:open|click|save|load|login|start|submit)|console\s*error|stack\s*trace|l[oỗ]i|b[iị]\s+l[oỗ]i|b[iị]\s+ch[aặ]n|b[iị]\s+treo|h[oỏ]ng|kh[oô]ng\s+ch[aạ]y|kh[oô]ng\s+m[oở]\s+đ[uư][oợ]c|kh[oô]ng\s+l[uư]u\s+đ[uư][oợ]c|kh[oô]ng\s+b[aấ]m\s+đ[uư][oợ]c|kh[oô]ng\s+hi[eệ]n|m[aà]n\s+h[iì]nh\s+tr[aắ]ng|m[aấ]t\s+d[uữ]\s+li[eệ]u|rusak|gagal|macet|tidak\s+berfungsi|tidak\s+bisa\s+(?:buka|simpan|klik)|layar\s+putih|kesalahan)(?=$|[\s,.;:!?])/iu;

const EDIT_RE = /(?:^|[\s,.;:!?])(?:edit|modify|change|update|adjust|tweak|rename|add|insert|append|remove|delete|drop|replace|switch|toggle|dark\s*mode|light\s*mode|color|theme|button|font|layout|revise|refine|s[uử]a|ch[iỉ]nh(?:\s+s[uử]a)?|đ[oổ]i|thay\s+đ[oổ]i|c[aậ]p\s+nh[aậ]t|th[eê]m|b[oổ]\s+sung|b[oỏ]\s+b[oớ]t|b[oớ]t|x[oó]a|x[oó]a\s+b[oỏ]|gi[aả]m|t[aă]ng|ch[eế]\s+đ[oộ]\s+t[oố]i|ch[eế]\s+đ[oộ]\s+s[aá]ng|giao\s+di[eệ]n|m[aà]u\s+s[aắ]c|đ[oổ]i\s+t[eê]n|s[uử]a\s+plan|s[uử]a\s+k[eế]\s+ho[aạ]ch|c[aậ]p\s+nh[aậ]t\s+k[eế]\s+ho[aạ]ch|ubah|ganti|tambah(?:kan)?|hapus|kurangi|mode\s+gelap|mode\s+terang|perbarui|revisi|warna|tema)(?=$|[\s,.;:!?])/iu;

const CREATE_RE = /(?:^|[\s,.;:!?])(?:create|build|make|generate|new\s+app|i\s+want\s+(?:an?\s+)?app|app\s+for|from\s+scratch|t[aạ]o(?:\s+cho\s+t[oô]i)?|x[aâ]y\s+d[uự]ng|l[aà]m\s+(?:cho\s+t[oô]i\s+)?(?:m[oộ]t\s+|1\s+)?(?:app|[uứ]ng\s+d[uụ]ng|web|trang)|t[oô]i\s+mu[oố]n\s+(?:m[oộ]t\s+|1\s+)?(?:app|[uứ]ng\s+d[uụ]ng|web|ph[aầ]n\s+m[eề]m)|vi[eế]t\s+(?:app|[uứ]ng\s+d[uụ]ng)|l[aậ]p\s+k[eế]\s+ho[aạ]ch|buat(?:kan)?\s+(?:saya\s+)?(?:aplikasi|app|web)|saya\s+mau\s+aplikasi|bikin\s+aplikasi|aplikasi\s+baru)(?=$|[\s,.;:!?])/iu;

const PLAN_EDIT_REF_RE = /(?:plan|k[eế]\s+ho[aạ]ch|b[aả]n\s+nh[aá]p|b[uư][oớ]c|step|m[aà]n\s+h[iì]nh|screen|rencana|fitur)/iu;

// Guard against Vietnamese word "trà sữa" matching "sửa" without diacritics
function hasTeaConflictOnly(text) {
  const withoutMilkTea = text.replace(/tr[aà]\s+s[uữ]a/giu, ' ');
  return !EDIT_RE.test(withoutMilkTea);
}

/**
 * @param {string} message
 * @param {{ hasPendingPlan?: boolean, isNewAppWorkspace?: boolean, hasProject?: boolean }} ctx
 * @returns {{ intent: 'ASK'|'CREATE'|'EDIT'|'BUG'|'APPROVE'|'CANCEL', confidence: number, reason: string }}
 */
export function classifyPanelIntent(message = '', ctx = {}) {
  const raw = String(message || '').trim();
  if (!raw) return { intent: INTENTS.ASK, confidence: 0.2, reason: 'empty' };

  const hasPendingPlan = Boolean(ctx.hasPendingPlan);
  const isNewAppWorkspace = Boolean(ctx.isNewAppWorkspace);

  // 1) Explicit CANCEL
  if (CANCEL_RE.test(raw)) {
    return { intent: INTENTS.CANCEL, confidence: 0.96, reason: 'explicit_cancel' };
  }

  // 2) Explicit APPROVE (only meaningful for a short affirmative or command token)
  if (raw.length <= 80 && APPROVE_RE.test(raw)) {
    return { intent: INTENTS.APPROVE, confidence: 0.95, reason: 'explicit_approve' };
  }

  // 3) ASK / EXPLAIN — ALWAYS takes precedence over CREATE/EDIT even when a plan is pending!
  const endsWithQuestion = /[?？]\s*$/.test(raw);
  const isPoliteAction = IMPERATIVE_POLITE_EDIT_RE.test(raw);
  if (ASK_STRONG_RE.test(raw) && !isPoliteAction) {
    return { intent: INTENTS.ASK, confidence: 0.95, reason: 'ask_explain_pattern' };
  }
  if ((endsWithQuestion || ASK_PREFIX_RE.test(raw)) && !isPoliteAction) {
    return { intent: INTENTS.ASK, confidence: endsWithQuestion ? 0.92 : 0.85, reason: endsWithQuestion ? 'question_mark' : 'ask_prefix' };
  }

  // 4) BUG / ERROR report
  if (BUG_RE.test(raw)) {
    return { intent: INTENTS.BUG, confidence: 0.9, reason: 'bug_report_pattern' };
  }

  // 5) EDIT (either modifying existing app or revising pending plan in place)
  const sanitizedForEdit = raw.replace(/tr[aà]\s+s[uữ]a/giu, ' ');
  const looksLikeEdit = EDIT_RE.test(sanitizedForEdit) && !hasTeaConflictOnly(raw);
  if (looksLikeEdit) {
    if (hasPendingPlan && (PLAN_EDIT_REF_RE.test(raw) || raw.length <= 260)) {
      return { intent: INTENTS.EDIT, confidence: 0.88, reason: 'edit_pending_plan' };
    }
    if (!isNewAppWorkspace) {
      return { intent: INTENTS.EDIT, confidence: 0.86, reason: 'edit_existing_app' };
    }
    // If on new app workspace and user wrote "tạo app ... thêm ...", treat as CREATE
    if (!CREATE_RE.test(raw)) {
      return { intent: INTENTS.EDIT, confidence: 0.8, reason: 'edit_request' };
    }
  }

  // 6) CREATE
  if (CREATE_RE.test(raw)) {
    return { intent: INTENTS.CREATE, confidence: 0.9, reason: 'create_request' };
  }

  // Default: on an existing project with no clear question, treat short directive as EDIT; otherwise ASK.
  if (hasPendingPlan) {
    return { intent: INTENTS.ASK, confidence: 0.55, reason: 'ambiguous_with_pending_plan_default_ask' };
  }
  if (isNewAppWorkspace) {
    return { intent: INTENTS.CREATE, confidence: 0.6, reason: 'new_app_idea' };
  }
  return { intent: INTENTS.ASK, confidence: 0.5, reason: 'default_ask' };
}

/**
 * Strip any previously concatenated plan header/prefix so editing a pending plan
 * NEVER chains old plan titles into the new title or brief.
 */
export function cleanPlanTitle(title = '', fallback = 'App') {
  let s = String(title || '').replace(/\s+/g, ' ').trim();
  // Remove leading repeated "Plan:" / "Kế hoạch:" / "Draft Plan" / quote wrapping
  s = s.replace(/^(?:(?:draft\s+)?plan|k[eế]\s+ho[aạ]ch|rencana|b[aả]n\s+nh[aá]p)\s*[:\-–—]?\s*/iu, '');
  s = s.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  // If someone accidentally chained two titles with " | " or " -> " or " + ", keep the last clean clause only when duplicated
  const parts = s.split(/\s+(?:\+|→|->|\/{2})\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1 && parts[0].length >= 6 && parts[1].length >= 4) {
    s = parts[parts.length - 1].replace(/^["'“”]+|["'“”]+$/g, '').trim();
  }
  if (s.length > 80) s = `${s.slice(0, 77).trim()}…`;
  return s || fallback;
}

const REVISION_EXPLICIT_RE = /(?:^|[\s,.;:!?])(?:s[uử]a\s+(?:l[aạ]i\s+)?(?:k[eế]\s+ho[aạ]ch|plan|b[uư][oớ]c)|c[aậ]p\s+nh[aậ]t\s+(?:k[eế]\s+ho[aạ]ch|plan)|b[oổ]\s+sung\s+(?:v[aà]o\s+)?(?:k[eế]\s+ho[aạ]ch|plan|b[uư][oớ]c)|th[eê]m\s+(?:v[aà]o\s+)?(?:k[eế]\s+ho[aạ]ch|plan|b[uư][oớ]c)|th[eê]m\s+n[uữ]a\s+l[aà]|ngo[aà]i\s+ra\s+(?:th[eê]m|c[oò]n)|revise\s+(?:the\s+)?plan|update\s+(?:the\s+)?plan|modify\s+(?:the\s+)?plan|add\s+to\s+(?:the\s+)?plan|also\s+add\s+to|revisi\s+rencana|ubah\s+rencana|tambahkan\s+ke\s+rencana)(?=$|[\s,.;:!?])/iu;

/**
 * Detect whether an incoming message explicitly intends to amend a pending draft plan
 * rather than starting an independent new request.
 */
export function looksLikePlanRevision(message = '') {
  const s = String(message || '').trim();
  if (!s) return false;
  return REVISION_EXPLICIT_RE.test(s);
}

/**
 * Lightweight multilingual Natural Language Understanding analyzer for everyday prompts.
 * Extracts what the user wants, concrete items/counts/themes/controls, and expected visible behavior
 * so the Coordinator AI always confirms accurate intent and builds faithful plans.
 */
export function analyzeNaturalRequest(message = '', { hasProject = false, hasPendingPlan = false, language = 'Vietnamese' } = {}) {
  const raw = String(message || '')
    .replace(/\[Selected UI Element:[^\]]*\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const lc = String(language || '').toLowerCase();
  const isVi = lc.includes('vietnam') || lc.startsWith('vi');
  const isId = lc.includes('indones') || lc.startsWith('id');

  const cls = classifyPanelIntent(raw, { hasPendingPlan, isNewAppWorkspace: !hasProject, hasProject });
  const isPlanRevisionCue = Boolean(hasPendingPlan && looksLikePlanRevision(raw));

  const extractedItems = [];
  // Capture explicit counted features (e.g., "7 ngôn ngữ phổ biến", "5 danh mục", "3 tab")
  const countedMatches = raw.match(/\b\d+\s+(?:ng[oô]n\s+ng[uữ](?:\s+ph[oổ]\s+bi[eế]n)?|languages?|tabs?|m[aà]n\s+h[iì]nh|screens?|m[uụ]c|n[uú]t|buttons?|ch[uứ]c\s+n[aă]ng|features?|categories|danh\s+m[uụ]c|m[aà]u|colors?|bi[eể]u\s+đ[oồ]|charts?)\b/giu) || [];
  for (const m of countedMatches) extractedItems.push(m.trim());

  // Color / theme cues
  const colorMatches = raw.match(/\b(?:m[aà]u\s+(?:t[ií]m|xanh(?:\s+d[uư][oơ]ng|\s+l[aá])?|đ[oỏ]|v[aà]ng|cam|h[oồ]ng|đen|tr[aắ]ng)|purple|violet|dark\s*mode|light\s*mode|ch[eế]\s+đ[oộ]\s+(?:t[oố]i|s[aá]ng)|chuy[eể]n\s+(?:giao\s+di[eệ]n|m[aà]u|ch[eế]\s+đ[oộ]|ng[oô]n\s+ng[uữ])|giao\s+di[eệ]n\s+m[aà]u\s+\p{L}+)\b/giu) || [];
  for (const m of colorMatches) extractedItems.push(m.trim());

  // Action/control cues (language selector, button, export, filter, chart, modal)
  const featureCuePatterns = [
    { re: /(?:ng[oô]n\s+ng[uữ]|language(?:\s+(?:switch(?:er)?|selector|toggle|picker))?|đa\s+ng[oô]n\s+ng[uữ]|i18n)/iu, vi: 'Bộ chọn & chuyển đổi đa ngôn ngữ trên giao diện', en: 'In-app multi-language switcher & UI translation', id: 'Pemilih & pengalih multi-bahasa di UI' },
    { re: /(?:n[uú]t\s+(?:ch[oọ]n|b[aấ]m|chuy[eể]n|đ[oổ]i|t[aả]i|xu[aấ]t|th[eê]m|x[oó]a)|button|toggle|switch(?:er)?)/iu, vi: 'Nút thao tác hiển thị rõ trên màn hình & gắn sự kiện click hoạt động ngay', en: 'Visible interactive button wired directly to working state/UI updates', id: 'Tombol interaktif terlihat jelas dan terhubung langsung ke aksi' },
    { re: /(?:m[aà]u\s+t[ií]m|purple|violet|theme|giao\s+di[eệ]n|dark\s*mode|light\s*mode|ch[eế]\s+đ[oộ]\s+(?:s[aá]ng|t[oố]i))/iu, vi: 'Chủ đề màu sắc / chế độ hiển thị có CSS variables rõ ràng & lưu lựa chọn', en: 'Theme/palette tokens updated with visible toggle & saved preference', id: 'Tema/warna diperbarui dengan CSS jelas & preferensi tersimpan' },
    { re: /(?:ch[uư]a\s+th[aấ]y|kh[oô]ng\s+hi[eệ]n|kh[oô]ng\s+th[aấ]y|missing|not\s+showing|kh[oô]ng\s+b[aấ]m\s+đ[uư][oợ]c|l[oỗ]i)/iu, vi: 'Khắc phục lỗi không hiển thị hoặc không phản hồi khi người dùng thao tác', en: 'Fix missing UI control or non-responsive interaction', id: 'Perbaiki elemen UI yang tidak muncul atau tidak merespons' },
    { re: /(?:xu[aấ]t|export|csv|excel|pdf|b[aá]o\s+c[aá]o|th[oố]ng\s+k[eê]|bi[eể]u\s+đ[oồ]|report|chart)/iu, vi: 'Báo cáo / biểu đồ / xuất dữ liệu từ dữ liệu thật', en: 'Real-data reporting, chart, or file export flow', id: 'Laporan, grafik, atau ekspor dari data asli' },
    { re: /(?:l[uư]u|th[eê]m|s[uử]a|x[oó]a|qu[aả]n\s+l[yý]|t[iì]m\s+ki[eế]m|l[oọ]c|save|create|crud|filter|search)/iu, vi: 'Thao tác lưu/cập nhật dữ liệu thật qua API & cơ sở dữ liệu', en: 'Real API + database persistence & interactive filtering', id: 'Simpan/ubah data nyata lewat API & database' },
  ];

  const expectations = [];
  for (const cue of featureCuePatterns) {
    if (cue.re.test(raw)) {
      expectations.push(isVi ? cue.vi : isId ? cue.id : cue.en);
    }
  }

  const dedupedItems = [...new Set(extractedItems.map((x) => x.replace(/\s+/g, ' ').trim()))].slice(0, 8);
  const dedupedExpectations = [...new Set(expectations)].slice(0, 5);

  const hasBugSymptom = Boolean(
    hasProject && /\b(?:missing|broken|not\s+showing|doesn['’]t\s+work)\b|kh[oô]ng\s+hi[eệ]n|kh[oô]ng\s+b[aấ]m|kh[oô]ng\s+ho[aạ]t\s+đ[oộ]ng|kh[oô]ng\s+l[uư]u/iu.test(raw),
  );
  const actionKind = !hasProject && cls.intent === INTENTS.CREATE
    ? 'create_app'
    : isPlanRevisionCue
      ? 'plan_revision'
      : (cls.intent === INTENTS.BUG || hasBugSymptom)
        ? 'fix_bug'
        : cls.intent === INTENTS.ASK
          ? 'explain'
          : (hasProject ? 'modify_app' : 'create_app');

  const cleanTopic = raw.slice(0, 220);
  const understoodSummary = isVi
    ? (actionKind === 'fix_bug'
      ? `Bạn đang báo lỗi / phần chưa hoạt động: "${cleanTopic}". Hệ thống cần kiểm tra đúng file đang render, tìm nguyên nhân gốc và sửa để hoạt động thật trên giao diện.`
      : actionKind === 'create_app'
        ? `Bạn muốn tạo ứng dụng mới: "${cleanTopic}".`
        : `Bạn muốn nâng cấp ứng dụng hiện tại theo yêu cầu: "${cleanTopic}".`)
    : isId
      ? (actionKind === 'fix_bug'
        ? `Anda melaporkan masalah: "${cleanTopic}". Sistem akan memeriksa file terkait, menemukan akar masalah, dan memperbaikinya.`
        : actionKind === 'create_app'
          ? `Anda ingin membuat aplikasi baru: "${cleanTopic}".`
          : `Anda ingin memperbarui aplikasi saat ini sesuai permintaan: "${cleanTopic}".`)
      : (actionKind === 'fix_bug'
        ? `You reported an issue: "${cleanTopic}". We need to inspect the active files, isolate the root cause, and fix the live behavior.`
        : actionKind === 'create_app'
          ? `You want to build a new app: "${cleanTopic}".`
          : `You want to update the existing app for: "${cleanTopic}".`);

  return {
    intent: cls.intent,
    confidence: cls.confidence,
    actionKind,
    isPlanRevisionCue,
    cleanTopic,
    extractedItems: dedupedItems,
    expectations: dedupedExpectations,
    understoodSummary,
  };
}
