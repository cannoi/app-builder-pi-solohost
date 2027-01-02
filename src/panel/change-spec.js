import crypto from 'node:crypto';
import { analyzeNaturalRequest, INTENTS } from './intent.js';
import { isMultiLangRequest } from '../runtime/app-data-inspector.js';

export const CHANGE_KINDS = Object.freeze([
  'theme',
  'font',
  'language',
  'layout',
  'feature',
  'bugfix',
  'data',
  'content',
]);

const COLOR_MAP = [
  { re: /(?<![\p{L}\p{N}_])(purple|violet|tím|màu\s*tim|ungu|lila|morado|roxo|紫|보라)(?![\p{L}\p{N}_])/iu, name: 'purple', primary: '#7c3aed', primaryHover: '#6d28d9', bg: '#f6f3ff', surface: '#ffffff', text: '#24143d', accent: '#a78bfa' },
  { re: /(?<![\p{L}\p{N}_])(blue|navy|xanh\s*dương|xanh\s*biển|biru|azul|青|파랑)(?![\p{L}\p{N}_])/iu, name: 'blue', primary: '#2563eb', primaryHover: '#1d4ed8', bg: '#f0f7ff', surface: '#ffffff', text: '#0f2544', accent: '#60a5fa' },
  { re: /(?<![\p{L}\p{N}_])(green|emerald|xanh\s*lá|xanh\s*ngọc|hijau|verde|緑|초록)(?![\p{L}\p{N}_])/iu, name: 'green', primary: '#059669', primaryHover: '#047857', bg: '#effdf5', surface: '#ffffff', text: '#063325', accent: '#34d399' },
  { re: /(?<![\p{L}\p{N}_])(pink|rose|hồng|màu\s*hong|rosa|ピンク|분홍)(?![\p{L}\p{N}_])/iu, name: 'pink', primary: '#db2777', primaryHover: '#be185d', bg: '#fff1f7', surface: '#ffffff', text: '#421028', accent: '#f472b6' },
  { re: /(?<![\p{L}\p{N}_])(orange|amber|cam|vàng\s*cam|naranja|laranja|オレンジ|주황)(?![\p{L}\p{N}_])/iu, name: 'orange', primary: '#ea580c', primaryHover: '#c2410c', bg: '#fff7ed', surface: '#ffffff', text: '#431407', accent: '#fb923c' },
  { re: /(?<![\p{L}\p{N}_])(red|crimson|đỏ|màu\s*đỏ|màu\s*do|merah|rojo|vermelho|赤|빨강)(?![\p{L}\p{N}_])/iu, name: 'red', primary: '#dc2626', primaryHover: '#b91c1c', bg: '#fef2f2', surface: '#ffffff', text: '#450a0a', accent: '#f87171' },
  { re: /(?<![\p{L}\p{N}_])(dark|tối|chế\s*độ\s*toi|màu\s*toi|gelap|oscuro|escuro|ダーク|다크)(?![\p{L}\p{N}_])/iu, name: 'dark', primary: '#8b5cf6', primaryHover: '#7c3aed', bg: '#0f172a', surface: '#1e293b', text: '#f1f5f9', accent: '#38bdf8' },
];

const THEME_RE = /(?<![\p{L}\p{N}_])(theme|color\s*theme|dark\s*mode|light\s*mode|dark\s*\/\s*light|light\s*\/\s*dark|giao\s*di[eệ]n\s*(?:m[aà]u|t[oố]i|s[aá]ng|tone|t[ií]m|xanh|đ[oỏ]|h[oồ]ng|cam)|ch[eế]\s*đ[oộ]\s*(?:t[oố]i|s[aá]ng|m[aà]u)|đ[oổ]i\s*(?:m[aà]u|theme|giao\s*di[eệ]n|n[eề]n)|n[aâ]ng\s*c[aấ]p\s*theme|m[aà]u\s*(?:t[ií]m|xanh|đ[oỏ]|h[oồ]ng|cam|v[aà]ng|n[eề]n)|make\s+(?:the\s+)?(?:app|ui|page|theme)\s+(?:purple|violet|blue|green|pink|orange|red|dark|light)|purple\s+theme|violet\s+theme|blue\s+theme|green\s+theme|pink\s+theme)(?![\p{L}\p{N}_])/iu;

const THEME_TOGGLE_CUE_RE = /(?<![\p{L}\p{N}_])(n[uú]t|toggle|switch(?:er)?|chuy[eể]n|ch[oọ]n|mode|ch[eế]\s*đ[oộ]|selector|button)(?![\p{L}\p{N}_])/iu;

const FONT_RE = /(?<![\p{L}\p{N}_])(font|ph[oô]ng\s*ch[uữ]|ch[uữ]\s*th[uư]\s*ph[aá]p|th[uư]\s*ph[aá]p|calligraphy|cursive|handwriting|serif|sans[-\s]*serif|monospace|typeface|ch[uữ]\s*ngh[eệ]\s*thu[aậ]t|ch[uữ]\s*vi[eế]t\s*tay|đ[oổ]i\s*font|đ[oổ]i\s*ki[eể]u\s*ch[uữ])(?![\p{L}\p{N}_])/iu;

const COMPLAINT_RE = /(?<![\p{L}\p{N}_])(t[oô]i\s*ch[uư]a\s*th[aấ]y|ch[uư]a\s*th[aấ]y|kh[oô]ng\s*th[aấ]y|ch[uư]a\s*c[oó]|kh[oô]ng\s*hi[eệ]n|ch[uư]a\s*hi[eệ]n|ch[uư]a\s*đ[oổ]i|v[aẫ]n\s*nh[uư]\s*c[uũ]|v[aẫ]n\s*ch[uư]a|ch[uư]a\s*ho[aạ]t\s*đ[oộ]ng|where\s+is|still\s+don'?t\s+see|don'?t\s+see|not\s+showing|didn'?t\s+change|still\s+the\s+same|not\s+there|missing\s+the)(?![\p{L}\p{N}_])/iu;

const DATA_RE = /(?<![\p{L}\p{N}_])(database|sqlite|seed|sample\s+data|d[uữ]\s*li[eệ]u\s*m[aẫ]u|csv|excel|export|import|sql|table|b[aả]ng\s*d[uữ]\s*li[eệ]u)(?![\p{L}\p{N}_])/iu;

const LAYOUT_RE = /(?<![\p{L}\p{N}_])(layout|responsive|mobile|scroll|overflow|cu[oộ]n|tr[aà]n|canh\s*gi[uữ]a|b[oố]\s*c[uụ]c|header|footer|sidebar|kho[aả]ng\s*c[aá]ch)(?![\p{L}\p{N}_])/iu;

const BUG_RE = /(?<![\p{L}\p{N}_])(s[uử]a\s*l[oỗ]i|b[iị]\s*l[oỗ]i|l[oỗ]i|crash|syntaxerror|referenceerror|typeerror|broken|doesn'?t\s+work|not\s+working|fix\s+(?:the\s+)?bug|fix\s+error|đ[oơ]|treo|kh[oô]ng\s*b[aấ]m\s*đ[uư][oợ]c)(?![\p{L}\p{N}_])/iu;

const CONTENT_RE = /(?<![\p{L}\p{N}_])(đ[oổ]i\s*ch[uữ]|đ[oổ]i\s*t[eê]n|s[uử]a\s*ch[uữ]|thay\s*th[aà]nh|rename|change\s+text|update\s+title|ti[eê]u\s*đ[eề])(?![\p{L}\p{N}_])/iu;

const DEFAULT_TARGETS_BY_KIND = Object.freeze({
  theme: ['public/index.html', 'public/styles.css', 'public/app.js'],
  font: ['public/styles.css', 'public/index.html'],
  language: ['public/index.html', 'public/app.js', 'public/styles.css'],
  layout: ['public/styles.css', 'public/index.html'],
  feature: ['public/index.html', 'public/app.js', 'public/styles.css'],
  bugfix: ['public/app.js', 'public/index.html', 'server.js'],
  data: ['server.js', 'public/app.js'],
  content: ['public/index.html'],
});

export function shortLang(language = 'en') {
  const s = String(language || 'en').trim().toLowerCase();
  if (s.startsWith('vi') || s.includes('vietnam')) return 'vi';
  if (s.startsWith('id') || s.includes('indones')) return 'id';
  return 'en';
}

export function detectColorSpec(text = '') {
  const s = String(text || '');
  for (const c of COLOR_MAP) {
    if (c.re.test(s)) return { ...c, re: undefined };
  }
  return null;
}

export function detectFontSpec(text = '') {
  const s = String(text || '');
  if (/th[uư]\s*ph[aá]p|calligraphy|cursive|handwriting|ch[uữ]\s*ngh[eệ]\s*thu[aậ]t|ch[uữ]\s*vi[eế]t\s*tay/iu.test(s)) {
    return {
      style: 'calligraphy',
      family: '"Palatino Linotype", "Book Antiqua", Georgia, "Times New Roman", serif',
      italic: true,
      letterSpacing: '0.02em',
    };
  }
  if (/monospace|code\s*font/iu.test(s)) {
    return {
      style: 'monospace',
      family: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      italic: false,
      letterSpacing: '0',
    };
  }
  if (/\bserif\b/iu.test(s)) {
    return {
      style: 'serif',
      family: 'Georgia, "Times New Roman", serif',
      italic: false,
      letterSpacing: '0',
    };
  }
  return {
    style: 'sans',
    family: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    italic: false,
    letterSpacing: '0',
  };
}

export function detectRequestedLangCount(text = '') {
  const m = String(text || '').match(/(?<![\p{L}\p{N}_])([2-9]|1[0-4])\s*(?:ng[oô]n\s*ng[uữ]|languages?|bahasa)(?![\p{L}\p{N}_])/iu);
  if (m) return Math.min(14, Math.max(2, Number(m[1])));
  return 2;
}

export function isComplaintMessage(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return false;
  return COMPLAINT_RE.test(clean);
}

export function normalizeSubjectKey(text = '') {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function jaccardSimilarity(a = '', b = '') {
  const sa = new Set(normalizeSubjectKey(a).split(' ').filter((w) => w.length > 1));
  const sb = new Set(normalizeSubjectKey(b).split(' ').filter((w) => w.length > 1));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

/**
 * Single source of truth Change Spec derived from user request + verified context.
 * Reuses analyzeNaturalRequest() from src/panel/intent.js without duplicating NLU logic.
 */
export function buildChangeSpec({
  message = '',
  approvedPlanText = '',
  language = 'Vietnamese',
  selectedElement = null,
  availableFiles = [],
  previousSpec = null,
  previousTurnReport = null,
  autoMode = false,
  source = 'panel',
} = {}) {
  const rawText = String(message || '').trim();
  const planText = String(approvedPlanText || '').trim();
  const lc = shortLang(language);
  const nlu = analyzeNaturalRequest(rawText, { hasProject: true, language });
  const isComplaint = Boolean(previousSpec && isComplaintMessage(rawText));

  // Intent lock: classify kind strictly from the clean user request (rawText), NEVER let approvedPlanText hijack intent.
  const isGreenfieldAppPrompt = /^(?:please\s+)?(?:build|create|make|develop|t[aạ]o|x[aâ]y\s*d[uự]ng|l[aà]m)\s+(?:me\s+)?(?:a|an|one|m[oộ]t)?\s*.{20,}\b(?:app|web\s*app|website|system|platform|board|journal|tracker|booking|dashboard|portal|manager|tool|ứng\s*dụng|phần\s*mềm)\b/iu.test(rawText)
    && /\b(?:crud|sqlite|database|backend|api|frontend|dashboard|manage|booking|appointments?|schedule|orders?|inventory|journal|records?|quản\s*lý|đặt\s*lịch)\b/i.test(rawText);
  const isMultiFeatureCodeReq = Boolean(
    /\b(?:app\.js|server\.js|index\.html|\/api\/|endpoint|crud|sqlite|database|backend|frontend|lightbox|upload|t[aạ]o\s*file|ho[aà]n\s*thi[eệ]n\s*(?:app|ch[uứ]c\s*n[aă]ng|giao\s*di[eệ]n)|th[eê]m\s*\/\s*s[uử]a\s*\/\s*x[oó]a|t[iì]m\s*ki[eế]m|l[oọ]c|s[aắ]p\s*x[eế]p|ki[eể]m\s*th[uử])\b/iu.test(rawText)
    && rawText.length > 45,
  );
  let kind = 'feature';
  if (!isGreenfieldAppPrompt && !isMultiFeatureCodeReq && isMultiLangRequest(rawText)) {
    kind = 'language';
  } else if (!isGreenfieldAppPrompt && !isMultiFeatureCodeReq && FONT_RE.test(rawText)) {
    kind = 'font';
  } else if (!isGreenfieldAppPrompt && !isMultiFeatureCodeReq && THEME_RE.test(rawText)) {
    kind = 'theme';
  } else if (isComplaint && previousSpec?.kind) {
    kind = previousSpec.kind;
  } else if (BUG_RE.test(rawText) && !isComplaint) {
    kind = 'bugfix';
  } else if (DATA_RE.test(rawText)) {
    kind = 'data';
  } else if (selectedElement && CONTENT_RE.test(rawText)) {
    kind = 'content';
  } else if (LAYOUT_RE.test(rawText)) {
    kind = 'layout';
  } else if (CONTENT_RE.test(rawText)) {
    kind = 'content';
  } else if (nlu.actionKind === 'fix_bug') {
    kind = 'bugfix';
  }

  const hintText = planText ? `${rawText}\n${planText}` : rawText;
  const colorHint = kind === 'theme' ? (detectColorSpec(rawText) || (isComplaint ? detectColorSpec(previousSpec?.rawText || '') : null)) : null;
  const fontHint = kind === 'font' ? detectFontSpec(rawText || hintText) : null;
  const langCount = kind === 'language' ? detectRequestedLangCount(rawText || hintText) : 0;
  const requireHeader = kind === 'language'
    ? /(?<![\p{L}\p{N}_])(header|top\s*bar|navbar|nav|thanh\s*ti[eê]u\s*đ[eề]|thanh\s*đ[aầ]u|tr[eê]n\s*c[uù]ng|g[oó]c\s*ph[aả]i)(?![\p{L}\p{N}_])/iu.test(rawText)
    : false;

  // Ambiguity detection & interpretations
  const interpretations = [];
  let chosen = null;
  let needsClarification = false;
  let clarificationQuestion = '';
  const assumptions = [];

  if (kind === 'theme') {
    const hasExplicitToggle = THEME_TOGGLE_CUE_RE.test(rawText);
    const hasWholeAppOnly = /n[eề]n\s*to[aà]n\s*app|make\s+(?:the\s+)?app\s+(?:purple|violet|blue|green|pink|orange|red|dark)|đ[oổ]i\s*m[aà]u\s*n[eề]n/iu.test(rawText) && !hasExplicitToggle;
    const cName = colorHint?.name || 'purple';
    interpretations.push(
      {
        id: 'add_theme_toggle',
        label: lc === 'vi' ? `Thêm nút chuyển giao diện màu ${cName} (lưu lựa chọn)` : `Add a ${cName} theme switcher button (saved)`,
        mode: 'toggle',
      },
      {
        id: 'apply_theme',
        label: lc === 'vi' ? `Áp dụng luôn giao diện màu ${cName} cho toàn bộ app` : `Apply the ${cName} theme to the entire app immediately`,
        mode: 'apply',
      },
    );
    if (hasExplicitToggle) {
      chosen = interpretations[0];
    } else if (hasWholeAppOnly) {
      chosen = interpretations[1];
    } else {
      // Default to toggle + palette so both visibility & switchability are satisfied
      chosen = interpretations[0];
      if (!autoMode) {
        needsClarification = true;
        clarificationQuestion = lc === 'vi'
          ? `Bạn muốn thêm **nút chuyển** sang giao diện màu ${cName} hay **đổi luôn** toàn bộ app sang màu ${cName}?`
          : `Would you like a **switcher button** for the ${cName} theme or to **recolor** the entire app now?`;
      } else {
        assumptions.push(
          lc === 'vi'
            ? `Chế độ Auto: mặc định thêm nút chuyển giao diện màu ${cName} kèm biến CSS và lưu lựa chọn.`
            : `Auto mode: defaulting to a ${cName} theme switcher button with CSS variables and saved preference.`,
        );
      }
    }
  } else if (kind === 'language') {
    const count = Math.max(2, langCount || 2);
    chosen = {
      id: 'i18n_switcher',
      label: lc === 'vi' ? `Thêm bộ chọn ${count} ngôn ngữ với từ điển thật và lưu lựa chọn` : `Add a ${count}-language switcher with real dictionary translations and saved preference`,
      langCount: count,
    };
    interpretations.push(chosen);
  } else if (kind === 'font') {
    const sel = selectedElement?.selector || 'h1';
    chosen = {
      id: 'font_selector',
      label: lc === 'vi' ? `Đổi phông chữ (${fontHint?.style || 'serif'}) cho ${sel}` : `Apply ${fontHint?.style || 'serif'} font to ${sel}`,
      selector: sel,
    };
    interpretations.push(chosen);
  }

  // Verified targets filtered against availableFiles when provided
  const defaultTargets = DEFAULT_TARGETS_BY_KIND[kind] || DEFAULT_TARGETS_BY_KIND.feature;
  const normAvailable = Array.isArray(availableFiles) && availableFiles.length
    ? availableFiles.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, ''))
    : [];
  const targets = normAvailable.length
    ? defaultTargets.filter((t) => normAvailable.includes(t))
    : [...defaultTargets];
  if (!targets.length && normAvailable.length) {
    const fallback = normAvailable.filter((f) => /^(?:public\/)?(?:index\.html|styles?\.css|app\.js|script\.js)$/i.test(f));
    targets.push(...(fallback.length ? fallback : normAvailable.slice(0, 3)));
  }

  // Machine-readable acceptance checks bound directly to Spec
  const checks = [
    { id: 'files_changed', type: 'files_changed', required: true, minChanged: 1 },
    { id: 'boot_ui', type: 'boot', required: true },
    { id: 'no_runtime_errors', type: 'no_errors', required: true },
  ];
  if (kind === 'theme') {
    checks.push({
      id: 'theme_visual_change',
      type: 'theme_toggle',
      required: true,
      color: colorHint?.name || 'purple',
      requireToggle: chosen?.mode !== 'apply',
      checkReloadPersistence: true,
    });
  } else if (kind === 'font') {
    checks.push({
      id: 'font_applied',
      type: 'font_change',
      required: true,
      selector: selectedElement?.selector || 'h1',
      style: fontHint?.style || 'calligraphy',
    });
  } else if (kind === 'language') {
    checks.push({
      id: 'i18n_switcher_works',
      type: 'i18n_switcher',
      required: true,
      requireHeader,
      minOptions: Math.max(2, langCount || 2),
      checkReloadPersistence: true,
    });
  } else if (kind === 'layout') {
    checks.push({ id: 'scroll_layout', type: 'scroll', required: true });
  } else if (kind === 'bugfix') {
    checks.push({ id: 'interactive_smoke', type: 'interaction', required: true });
  }

  // Multi-step decomposition with Handoff Packets (B5)
  const steps = buildDecomposedSteps({ kind, rawText, langCount, targets, colorHint, fontHint, selectedElement, checks, lc });

  const subject = kind === 'theme'
    ? `theme:${colorHint?.name || 'default'}`
    : kind === 'language'
      ? `language:${langCount || 2}`
      : kind === 'font'
        ? `font:${fontHint?.style || 'serif'}:${selectedElement?.selector || 'h1'}`
        : `${kind}:${normalizeSubjectKey(rawText).slice(0, 60)}`;

  const idSeed = `${kind}|${subject}|${rawText.slice(0, 120)}`;
  const id = `spec-${crypto.createHash('sha1').update(idSeed).digest('hex').slice(0, 10)}`;

  return {
    id,
    rawText,
    language,
    kind,
    subject,
    colorHint,
    fontHint,
    langCount,
    requireHeader,
    interpretations,
    chosen,
    needsClarification,
    clarificationQuestion,
    assumptions,
    targets,
    steps,
    checks,
    risk: kind === 'language' || kind === 'feature' || kind === 'data' ? 'medium' : 'low',
    source,
    isComplaint,
    complaintOfPrev: isComplaint ? previousSpec?.id || null : null,
    previousEvidence: isComplaint && previousTurnReport ? {
      outcome: previousTurnReport.outcome || null,
      filesWritten: previousTurnReport.filesWritten || [],
      stopReason: previousTurnReport.stopReason || null,
      model: previousTurnReport.model || null,
    } : null,
    understoodSummary: nlu.understoodSummary,
    extractedItems: nlu.extractedItems,
  };
}

function buildDecomposedSteps({ kind, rawText, langCount, targets, colorHint, fontHint, selectedElement, checks, lc }) {
  const htmlTarget = targets.find((t) => /\.html?$/i.test(t)) || 'public/index.html';
  const cssTarget = targets.find((t) => /\.css$/i.test(t)) || 'public/styles.css';
  const jsTarget = targets.find((t) => /\.(?:js|mjs)$/i.test(t)) || 'public/app.js';

  const makePacket = (idx, title, goal, allowedPaths, stepChecks) => ({
    stepId: `step-${idx}`,
    title,
    goal,
    handoffPacket: {
      facts: [`Target files: ${allowedPaths.join(', ')}`],
      allowedPaths,
      forbiddenPaths: ['node_modules/**', '.git/**', 'data/**'],
      checks: stepChecks,
      outputSchema: { changedFiles: 'string[]', assumptions: 'string[]', unverified: 'string[]' },
    },
  });

  if (kind === 'language') {
    const n = Math.max(2, langCount || 7);
    return [
      makePacket(1,
        lc === 'vi' ? 'Quét chữ cứng trên giao diện' : 'Scan visible UI text',
        lc === 'vi' ? `Xác định tiêu đề, nút bấm, nhãn trong ${htmlTarget} để gắn khóa dịch.` : `Identify headings, buttons, and labels in ${htmlTarget} for translation keys.`,
        [htmlTarget], ['scan_complete']),
      makePacket(2,
        lc === 'vi' ? `Tạo bộ từ điển ${n} ngôn ngữ` : `Create ${n}-language dictionary`,
        lc === 'vi' ? `Xây dựng từ điển thật cho ${n} ngôn ngữ phổ biến (không dùng stub giả).` : `Build real dictionary entries for ${n} popular languages (no stub notices).`,
        [jsTarget], ['dictionary_complete']),
      makePacket(3,
        lc === 'vi' ? 'Gắn nút chọn ngôn ngữ & lưu lựa chọn' : 'Mount language switcher & persist choice',
        lc === 'vi' ? `Hiển thị nút chọn #lang-switcher trên header của ${htmlTarget}, đổi chữ DOM tức thì và lưu localStorage.` : `Render #lang-switcher in ${htmlTarget} header, translate DOM immediately, and persist to localStorage.`,
        [htmlTarget, jsTarget, cssTarget], ['i18n_switcher_works']),
      makePacket(4,
        lc === 'vi' ? 'Kiểm chứng đổi ngôn ngữ thật' : 'Verify live language switching',
        lc === 'vi' ? 'Kiểm tra chuyển ít nhất 2 ngôn ngữ và xác nhận nội dung DOM thực sự thay đổi.' : 'Switch at least 2 locales and confirm visible DOM text changes.',
        [htmlTarget, jsTarget], ['i18n_switcher_works', 'no_runtime_errors']),
    ];
  }

  if (kind === 'theme') {
    const cName = colorHint?.name || 'purple';
    return [
      makePacket(1,
        lc === 'vi' ? `Thêm biến màu ${cName} & CSS` : `Add ${cName} CSS theme tokens`,
        lc === 'vi' ? `Khai báo CSS variables cho giao diện ${cName} trong ${cssTarget}.` : `Define ${cName} theme CSS variables in ${cssTarget}.`,
        [cssTarget], ['theme_visual_change']),
      makePacket(2,
        lc === 'vi' ? 'Gắn nút chuyển giao diện & lưu lựa chọn' : 'Wire theme toggle & persistence',
        lc === 'vi' ? `Thêm nút #paf-theme-toggle trong ${htmlTarget}, áp dụng data-theme và lưu localStorage.` : `Add #paf-theme-toggle in ${htmlTarget}, apply data-theme, and save to localStorage.`,
        [htmlTarget, jsTarget], ['theme_visual_change', 'no_runtime_errors']),
    ];
  }

  if (kind === 'font') {
    const sel = selectedElement?.selector || 'h1';
    return [
      makePacket(1,
        lc === 'vi' ? `Áp dụng kiểu chữ ${fontHint?.style || 'serif'}` : `Apply ${fontHint?.style || 'serif'} font`,
        lc === 'vi' ? `Cập nhật font-family an toàn cho "${sel}" trong ${cssTarget}.` : `Apply safe font-family stack to "${sel}" in ${cssTarget}.`,
        [cssTarget, htmlTarget], ['font_applied']),
    ];
  }

  return [
    makePacket(1,
      rawText.slice(0, 80) || (lc === 'vi' ? 'Cập nhật ứng dụng' : 'Update app'),
      rawText,
      targets,
      checks.map((c) => c.id)),
  ];
}

/**
 * Detect repeated user requests within a rolling window (default 30 minutes).
 */
export function detectRepeatedRequest(history = [], spec = {}, now = Date.now(), windowMs = 30 * 60_000) {
  const rows = Array.isArray(history) ? history : [];
  let matches = 0;
  for (const row of rows) {
    if (row?.providerError === true || row?.executed === false) continue;
    const ts = Date.parse(row?.at || row?.createdAt || '');
    if (!Number.isFinite(ts) || (now - ts) > windowMs || ts > now + 60_000) continue;
    const prevSpec = row?.spec || {};
    const sameSubject = prevSpec.kind && spec.kind && prevSpec.kind === spec.kind && prevSpec.subject === spec.subject;
    const sim = jaccardSimilarity(row?.spec?.rawText || row?.rawText || '', spec.rawText || '');
    if (sameSubject || sim >= 0.65) {
      matches += 1;
    }
  }
  return {
    repeated: matches >= 1,
    repeatCount: matches,
    strategy: nextEscalationStrategy(matches),
  };
}

/**
 * Escalate execution strategy as user repeats the same request:
 *   0 -> recipe_then_default
 *   1 -> json_patch_first
 *   2+ -> narrow_agent_escalated
 */
export function nextEscalationStrategy(repeatCount = 0) {
  const n = Number(repeatCount || 0);
  if (n <= 0) return { level: 0, mode: 'recipe_or_default', label: 'L0' };
  if (n === 1) return { level: 1, mode: 'json_patch_first', label: 'L1' };
  return { level: 2, mode: 'narrow_agent_escalated', label: 'L2' };
}

/**
 * Build a concise localized message explaining the escalation when a user repeats a request.
 */
export function formatRepeatEscalationNotice({ repeatCount = 1, strategy = {}, language = 'Vietnamese' } = {}) {
  const lc = shortLang(language);
  const attempt = repeatCount + 1;
  if (lc === 'vi') {
    return `Mình thấy bạn yêu cầu lại lần ${attempt} và cách trước chưa ra kết quả mong muốn. Lần này mình chuyển sang chiến lược **${strategy.label || 'L1'}** (${strategy.mode === 'json_patch_first' ? 'vá JSON trực tiếp' : 'thu nhỏ phạm vi & đổi model'}) để sửa thật ngay.`;
  }
  if (lc === 'id') {
    return `Permintaan ini diulang ke-${attempt} kali. Kali ini saya naikkan strategi ke **${strategy.label || 'L1'}** agar perubahan benar-benar diterapkan.`;
  }
  return `You repeated this request (attempt ${attempt}). Escalating strategy to **${strategy.label || 'L1'}** (${strategy.mode === 'json_patch_first' ? 'direct JSON patch' : 'narrower scope & model rotation'}) to apply a real change.`;
}

export function buildChangeSpecSummaryForPrompt(spec) {
  if (!spec || typeof spec !== 'object') return '';
  const lines = [
    `CHANGE SPEC [${spec.id}]: kind=${spec.kind} subject=${spec.subject}`,
    spec.chosen?.label ? `Chosen interpretation: ${spec.chosen.label}` : '',
    spec.colorHint ? `Target color palette: ${spec.colorHint.name} (primary=${spec.colorHint.primary}, bg=${spec.colorHint.bg})` : '',
    spec.fontHint ? `Target font: ${spec.fontHint.style} (${spec.fontHint.family})` : '',
    spec.langCount >= 2 ? `Target languages: at least ${spec.langCount} real languages${spec.requireHeader ? ' with header switcher' : ''}` : '',
    spec.targets?.length ? `Verified targets: ${spec.targets.join(', ')}` : '',
    spec.checks?.length ? `Required checks: ${spec.checks.map((c) => c.id).join(', ')}` : '',
  ].filter(Boolean);
  return lines.join('\n');
}
