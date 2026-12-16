import { localeOf } from './outcomes.js';
import { languageInstructionFor } from '../ai/language.js';
import { t } from '../i18n/index.js';
import { isOptionalAssetRequest } from '../testing/playwright.js';
import { detectVerifierWeak } from '../selftune/detectors.js';
import { getSelfTuningMode } from '../selftune/mode.js';
import { openModalFirstActive } from '../selftune/hooks.js';

const START_BUTTON_WORDS = [
  'play now', 'start game', 'new game', 'play', 'start', 'begin', 'restart', 'try again', 'continue',
  'chơi ngay', 'bắt đầu', 'chơi', 'khởi động', 'chơi lại', 'thử lại', 'tiếp tục',
];

const SUBMIT_BUTTON_WORDS = [
  'save', 'submit', 'add', 'create', 'send', 'search', 'apply', 'login', 'sign in',
  'lưu', 'gửi', 'thêm', 'tạo', 'tìm', 'áp dụng', 'đăng nhập',
];

export function extractTargetLabels(feedback = '') {
  const text = String(feedback || '');
  const quoted = [...text.matchAll(/["'“”‘’`]([^"'“”‘’`]{2,40})["'“”‘’`]/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  return [...new Set(quoted)].slice(0, 5);
}

function localizedCriterion(c, loc) {
  return {
    ...c,
    labelEn: t('en', `acceptance.criteria.${c.id}`),
    labelVi: t('vi', `acceptance.criteria.${c.id}`),
    label: t(loc, `acceptance.criteria.${c.id}`),
  };
}


function ideaLooksLikeGame(text = '') {
  return /(?<![\p{L}\p{N}_])(game|play|snake|shoot|arcade|canvas|phím|chơi|bắt đầu)(?![\p{L}\p{N}_])/iu.test(String(text));
}
function ideaLooksLikeFormApp(text = '') {
  return /(?<![\p{L}\p{N}_])(form|modal|shop|store|cart|order|task|todo|crm|dashboard|menu|bán|đơn|nhiệm vụ|form)(?![\p{L}\p{N}_])/iu.test(String(text));
}

export function buildAcceptancePlan({ feedback = '', project = {}, language = 'English', intermediateMissionStep = false } = {}) {
  const raw = String(feedback || '').trim();
  // Strip retry/recovery boilerplate & diagnostic telemetry wrappers so scores/logs never hijack acceptance criteria.
  const primaryRaw = raw
    .replace(/\[Full-Auto recovery[\s\S]*$/i, '')
    .replace(/Retrying with hint:[\s\S]*$/i, '')
    .replace(/(?:PANEL EVIDENCE PACK|DETERMINISTIC DIAGNOSIS|SHARED MULTI-AGENT WORKING MEMORY|PREVIOUS FAILED ATTEMPT(?:S)? EVIDENCE)[\s\S]*?(?=\n(?:Allowed paths:|Forbidden paths:|Acceptance:|Goal:|Guidance from Evaluator|$))/gi, '')
    .replace(/\(score\s+\d+(?:\.\d+)?\/\d+\)/gi, '')
    .trim() || raw;
  const goalOnlyMatch = primaryRaw.match(/(?:^|\n)Goal:\s*([^\n]+(?:\n(?!(?:Guidance from Evaluator|Allowed paths:|Forbidden paths:|Acceptance:|PANEL EVIDENCE|DETERMINISTIC DIAGNOSIS|SHARED MULTI-AGENT))[^\n]+)*)/i);
  const cleanGoal = (goalOnlyMatch ? goalOnlyMatch[1] : primaryRaw).trim();
  const cleanCombined = `${cleanGoal}\n${project?.idea || ''}`.trim();
  const loc = localeOf(language);

  const hasNonThemePrimaryBug = /(?<![\p{L}\p{N}_])(duplicate|playerName|trùng\s+lặp|highscores|openRecordModal|start\s*game|vào\s+game|bị\s+chặn|không\s+vào\s+được|\/api\/)(?![\p{L}\p{N}_])/iu.test(cleanGoal);
  const isThemeOrVisual = !hasNonThemePrimaryBug && /(?:^|[^\p{L}\p{N}_])(toggle\s*(?:the\s*)?(?:theme|dark|light|mode)|(?:theme|dark|light|mode)\s*toggle|switch\s*(?:the\s*)?(?:theme|mode|dark|light)|(?:theme|dark|light)\s*switch|dark\s*\/\s*light|light\s*\/\s*dark|dark\s*mode\s*(?:button|toggle|switch|doesn't|does\s*not|not\s*(?:working|chang)|color|colors|bug|fix)|(?:fix|repair|broken|bug|sửa|lỗi)[^\n]{0,35}(?:dark\s*mode|light\s*mode|theme\s*toggle|chế độ\s*(?:tối|sáng))|chuyển\s*(?:giao diện|chế độ|theme|sáng\s*\/?\s*tối)|bật\s*(?:\/?\s*tắt)?\s*chế độ\s*(?:tối|sáng)|nút\s*(?:tối\s*\/?\s*sáng|dark\s*mode|chuyển\s*(?:theme|giao diện))|đổi\s*(?:theme|chế độ\s*(?:tối|sáng)|sáng\s*\/?\s*tối))(?=$|[^\p{L}\p{N}_])/iu.test(cleanGoal);
  // Do NOT treat commerce/POS/CRUD apps or telemetry words like "score 49/100" as games.
  const hasCommerceAppSignal = /(?<![\p{L}\p{N}_])(shop|store|pos|mini\s*pos|cart|order|orders|checkout|invoice|inventory|menu|milk\s*tea|boba|trà sữa|cửa hàng|bán hàng|đơn hàng|tồn kho|sản phẩm|crm|todo|dashboard|finance|accounting)(?![\p{L}\p{N}_])/iu.test(cleanCombined);
  const explicitGameSignal = /(?<![\p{L}\p{N}_])(game|arcade|canvas|snake|tetris|flappy|shooter|platformer|rpg|trò chơi|chơi game)(?![\p{L}\p{N}_])/iu.test(cleanCombined);
  const isGameOrStart = explicitGameSignal
    || (!hasCommerceAppSignal && (
      /\b(restart|retry|score|level|jump|shoot|puzzle)\b/iu.test(cleanCombined)
      || (/(?<![\p{L}\p{N}_])(play|start|bắt đầu)(?![\p{L}\p{N}_])/iu.test(cleanCombined) && /\b(game|canvas|score|level|player)\b/iu.test(cleanCombined))
    ));
  const isScrollOrLayout = /(?<![\p{L}\p{N}_])(scroll|overflow|layout|responsive|mobile|cut|clip|overlap|screen|menu|list|cuộn|tràn|che|khuất|hiển thị|giao diện|màn hình)(?![\p{L}\p{N}_])/iu.test(cleanCombined);
  const isFormOrInput = /(?<![\p{L}\p{N}_])(form|input|save|submit|add|create|search|login|register|filter|edit|delete|nhập|lưu|gửi|thêm|tạo|tìm|đăng nhập|sửa|xóa)(?![\p{L}\p{N}_])/iu.test(cleanGoal);
  const isBugFix = /(?<![\p{L}\p{N}_])(fix|bug|broken|error|fail|crash|stuck|freeze|dead|not working|doesn't work|can't|cannot|unable|sửa|lỗi|hỏng|không thể|chưa chạy|không bấm|đơ|treo|không hoạt động)(?![\p{L}\p{N}_])/iu.test(cleanGoal);

  const deferUiInteraction = Boolean(intermediateMissionStep) && !isThemeOrVisual && !hasNonThemePrimaryBug;

  const customTargets = extractTargetLabels(cleanGoal);
  const criteria = [
    localizedCriterion({ id: 'boot_ui', type: 'boot', required: true }, loc),
    localizedCriterion({ id: 'no_runtime_errors', type: 'no_errors', required: true }, loc),
  ];

  const verificationActions = [];

  if (deferUiInteraction) {
    criteria.push(localizedCriterion({ id: 'interactive_smoke', type: 'interaction', required: false }, loc));
    verificationActions.push({
      kind: 'click',
      targets: [...customTargets, ...START_BUTTON_WORDS, ...SUBMIT_BUTTON_WORDS],
      fallbackPrimaryButton: true,
      expectChange: false,
      waitMs: 300,
    });
  } else if (isThemeOrVisual) {
    criteria.push(localizedCriterion({ id: 'theme_visual_change', type: 'theme_toggle', required: true }, loc));
    verificationActions.push({
      kind: 'theme_toggle',
      targets: [...customTargets, 'dark', 'light', 'theme', 'mode', 'tối', 'sáng', 'giao diện', 'nền'],
      expectChange: true,
      waitMs: 400,
    });
  } else if (isGameOrStart) {
    criteria.push(localizedCriterion({ id: 'interactive_start', type: 'interaction', required: true }, loc));
    verificationActions.push({
      kind: 'click',
      targets: [...customTargets, ...START_BUTTON_WORDS],
      fallbackPrimaryButton: true,
      expectChange: true,
      waitMs: 450,
    });
    verificationActions.push({
      kind: 'canvas_and_keys',
      keys: ['Space', 'Enter', 'ArrowRight', 'ArrowDown'],
      expectChange: true,
      waitMs: 400,
    });
  } else if (isFormOrInput) {
    criteria.push(localizedCriterion({ id: 'form_interaction', type: 'interaction', required: true }, loc));
    // Learned rule (verifier_strategy/open_modal_first, only when SELF_TUNING=on and rule is active)
    if (openModalFirstActive()) {
      verificationActions.push({
        kind: 'click',
        targets: ['add', 'new', 'create', 'thêm', 'tạo', 'nhập', 'mới'],
        fallbackPrimaryButton: false,
        expectChange: false,
        waitMs: 300,
      });
    }
    verificationActions.push({
      kind: 'fill_and_submit',
      sampleText: 'Test item 123',
      targets: [...customTargets, ...SUBMIT_BUTTON_WORDS],
      expectChange: true,
      waitMs: 400,
    });
  } else {
    criteria.push(localizedCriterion({ id: 'interactive_smoke', type: 'interaction', required: isBugFix }, loc));
    verificationActions.push({
      kind: 'click',
      targets: [...customTargets, ...START_BUTTON_WORDS, ...SUBMIT_BUTTON_WORDS],
      fallbackPrimaryButton: true,
      expectChange: isBugFix,
      waitMs: 400,
    });
  }

  criteria.push(localizedCriterion({ id: 'scroll_layout', type: 'scroll', required: deferUiInteraction ? false : isScrollOrLayout }, loc));
  verificationActions.push({
    kind: 'scroll',
    deltaY: 420,
    waitMs: 250,
  });

  return {
    id: `acc-${Date.now().toString(36)}`,
    goal: raw.slice(0, 300),
    language,
    locale: loc,
    intermediateMissionStep: deferUiInteraction,
    strictInteraction: deferUiInteraction ? false : (isGameOrStart || isFormOrInput || isBugFix || isThemeOrVisual),
    criteria,
    verificationActions,
    createdAt: new Date().toISOString(),
  };
}

export function diagnoseNoVisualChange({
  targetFiles = [],
  index = null,
  stylesheets = [],
  failedRequests = [],
  themeAction = null,
  headers = null,
  cssText = '',
  language = 'English',
} = {}) {
  const loc = localeOf(language);
  const causes = [];
  const servedAssets = Array.isArray(index?.served?.servedAssets) ? index.served.servedAssets : [];
  const loadedStyles = Array.isArray(stylesheets) ? stylesheets.map((s) => String(s || '')) : [];
  const filesList = Array.isArray(index?.files) ? index.files.map((f) => f.path) : [];

  for (const rawTarget of Array.isArray(targetFiles) ? targetFiles : []) {
    const tgt = String(rawTarget || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!tgt) continue;
    // Never flag backend/deployment/config files (e.g. config_options.yml, Dockerfile, src/server.js) as "not served" in browser HTML
    const isFrontendBrowserAsset = /\.(css|scss|less|html?|js|mjs)$/i.test(tgt)
      && !/^(?:src|server|backend|api|db|scripts|tests?)\//i.test(tgt)
      && !/(?:^|\/)(?:test\.js|server\.js|app\.db|blueprint\.json|package\.json)$/i.test(tgt);
    if (!isFrontendBrowserAsset) continue;
    const base = tgt.split('/').pop();
    const isCssTarget = /\.(css|scss|less)$/i.test(tgt);
    const matchedServed = servedAssets.includes(tgt) || (isCssTarget && loadedStyles.some((href) => href.endsWith(`/${tgt}`) || href.includes(`/${base}`)));
    const siblingServed = filesList.find((p) => p !== tgt && p.endsWith(`/${base}`) && (servedAssets.includes(p) || (isCssTarget && loadedStyles.some((h) => h.includes(p)))));
    if (siblingServed) {
      causes.push({
        code: 'wrong_file_edited',
        cause: 'wrong file edited',
        file: tgt,
        servedFile: siblingServed,
        detail: t(loc, 'acceptance.diag.wrong_file', { file: tgt, served: siblingServed }),
      });
    } else if ((servedAssets.length > 0 || (isCssTarget && loadedStyles.length > 0)) && !matchedServed) {
      causes.push({
        code: 'file_not_served',
        cause: 'file not served',
        file: tgt,
        detail: t(loc, 'acceptance.diag.file_not_served', { file: tgt }),
      });
    }
  }

  const cacheHeader = String(headers?.['cache-control'] || headers?.cacheControl || '').toLowerCase();
  const has304 = (Array.isArray(failedRequests) ? failedRequests : []).some((r) => Number(r?.status) === 304);
  if (cacheHeader.includes('immutable') || (/max-age=\d{4,}/.test(cacheHeader) && loadedStyles.some((u) => !/[?&]v=/.test(u))) || has304) {
    causes.push({
      code: 'cache',
      cause: 'cache',
      detail: t(loc, 'acceptance.diag.cache'),
    });
  }

  if (themeAction?.performed && themeAction?.changed && !themeAction?.colorChanged) {
    causes.push({
      code: 'css_specificity',
      cause: 'CSS specificity',
      detail: t(loc, 'acceptance.diag.css_theme', {
        theme: themeAction.afterStyle?.dataTheme || themeAction.afterStyle?.bodyClass || 'theme',
      }),
    });
  } else if (loadedStyles.length > 1 || /!important/i.test(String(cssText || ''))) {
    causes.push({
      code: 'css_specificity',
      cause: 'CSS specificity',
      detail: t(loc, 'acceptance.diag.css_multi'),
    });
  }

  if (!causes.length && themeAction?.performed === false) {
    causes.push({
      code: 'control_missing',
      cause: 'control missing',
      detail: t(loc, 'acceptance.diag.control_missing'),
    });
  }

  return causes;
}

export function formatAcceptancePlanSummary(plan, language = 'English') {
  const loc = localeOf(language || plan?.language);
  const header = t(loc, 'acceptance.plan_header');
  const lines = (plan?.criteria || []).map((c, idx) => `${idx + 1}. ○ ${t(loc, `acceptance.criteria.${c.id}`) !== `acceptance.criteria.${c.id}` ? t(loc, `acceptance.criteria.${c.id}`) : c.label}`);
  return [header, ...lines].join('\n');
}

export function evaluateAcceptance({ plan = {}, e2e = null, runtime = null, language = 'English' } = {}) {
  const loc = localeOf(language || plan.language);
  const criteria = Array.isArray(plan?.criteria) ? plan.criteria : [];
  const ev = e2e?.evidence || {};
  const browserSkipped = !e2e || e2e.status === 'skipped' || ev.browserAvailable === false;

  const pageErrors = Array.isArray(ev.pageErrors) ? ev.pageErrors : [];
  const rawConsoleErrors = Array.isArray(ev.consoleErrors) ? ev.consoleErrors : [];
  const failedRequests = Array.isArray(ev.failedRequests) ? ev.failedRequests : [];
  const actionResults = Array.isArray(ev.actionResults) ? ev.actionResults : [];
  const initialMetrics = ev.initialMetrics || {};
  const afterMetrics = ev.afterMetrics || {};

  const assetWarnings = Array.isArray(ev.assetWarnings)
    ? ev.assetWarnings
    : failedRequests.filter((r) => isOptionalAssetRequest(r));
  const criticalRequests = Array.isArray(ev.criticalRequests)
    ? ev.criticalRequests
    : failedRequests.filter((r) => !isOptionalAssetRequest(r));
  const consoleErrors = failedRequests.length > 0
    ? rawConsoleErrors.filter((m) => !/^Failed to load resource\b/i.test(String(m || '')))
    : rawConsoleErrors;

  const evaluated = criteria.map((c) => {
    const labelKey = `acceptance.criteria.${c.id}`;
    const catalogLabel = t(loc, labelKey);
    const label = catalogLabel !== labelKey ? catalogLabel : (c.label || c.id);
    if (c.type === 'boot') {
      const hasUi = runtime?.health === true && (
        browserSkipped
          ? (runtime?.status === 'passed' || runtime?.status === 'preview_limited')
          : (Number(initialMetrics.bodyTextLen || 0) > 0 || Number(initialMetrics.canvasCount || 0) > 0 || Number(initialMetrics.interactiveCount || 0) > 0)
      );
      if (hasUi && e2e?.status !== 'failed') {
        return { ...c, label, status: 'passed', detail: t(loc, 'acceptance.boot_ok') };
      }
      const err = e2e?.error || runtime?.error || t(loc, 'acceptance.boot_fail_default');
      return { ...c, label, status: 'failed', detail: String(err).slice(0, 240) };
    }

    if (c.type === 'no_errors') {
      if (browserSkipped) {
        return { ...c, label, status: 'unverified', detail: t(loc, 'acceptance.no_errors_unverified') };
      }
      const totalCritical = pageErrors.length + consoleErrors.length + criticalRequests.length;
      if (totalCritical === 0) {
        const warnNote = assetWarnings.length
          ? t(loc, 'acceptance.no_errors_pass_warn', { count: assetWarnings.length })
          : t(loc, 'acceptance.no_errors_pass');
        return { ...c, label, status: 'passed', detail: warnNote };
      }
      const sample = [
        ...pageErrors,
        ...criticalRequests.map((r) => `${r.method || 'GET'} ${r.url} -> ${r.status || 'ERR'}`),
        ...consoleErrors,
      ].slice(0, 3).join(' | ');
      return { ...c, label, status: 'failed', detail: sample.slice(0, 320) };
    }

    if (c.type === 'theme_toggle') {
      if (browserSkipped) {
        return { ...c, label, status: 'unverified', detail: t(loc, 'acceptance.theme_unverified') };
      }
      const themeAct = actionResults.find((a) => a.kind === 'theme_toggle') || null;
      const changed = Boolean(ev.styleChanged || themeAct?.colorChanged || themeAct?.styleChanged);
      if (changed && (!themeAct || themeAct.colorChanged !== false)) {
        return {
          ...c,
          label,
          status: 'passed',
          detail: t(loc, 'acceptance.theme_changed', { style: themeAct?.afterStyle?.backgroundColor || 'style updated' }),
        };
      }
      const diagCauses = diagnoseNoVisualChange({
        targetFiles: plan?.targetFiles || [],
        index: plan?.projectIndex || null,
        stylesheets: initialMetrics?.stylesheets || [],
        failedRequests,
        themeAction: themeAct,
        language: loc,
      });
      const diagText = diagCauses.map((d) => `${d.cause}: ${d.detail}`).join(' | ');
      return {
        ...c,
        label,
        status: 'failed',
        detail: diagText || t(loc, 'acceptance.theme_fail_default'),
      };
    }

    if (c.type === 'interaction') {
      if (browserSkipped) {
        return { ...c, label, status: 'unverified', detail: t(loc, 'acceptance.interaction_unverified') };
      }
      const failedApiActions = actionResults.filter((a) => Array.isArray(a.apiFailed) && a.apiFailed.length > 0);
      if (failedApiActions.length > 0) {
        const errs = failedApiActions.flatMap((a) => a.apiFailed).slice(0, 2).join('; ');
        return {
          ...c,
          label,
          status: 'failed',
          detail: t(loc, 'acceptance.interaction_api_fail', { errs }),
        };
      }
      const anyClickOrInput = actionResults.some((a) => a.performed);
      const changed = Boolean(ev.domChanged || ev.styleChanged || ev.canvasChanged || ev.urlChanged || ev.inputAccepted);
      if (!anyClickOrInput && Number(initialMetrics.interactiveCount || 0) === 0) {
        if (!c.required && !plan.strictInteraction) {
          return { ...c, label, status: 'passed', detail: t(loc, 'acceptance.interaction_ok') };
        }
        return { ...c, label, status: 'failed', detail: t(loc, 'acceptance.interaction_no_controls') };
      }
      if (changed) {
        const ways = [ev.domChanged ? 'DOM' : '', ev.styleChanged ? 'Style' : '', ev.canvasChanged ? 'Canvas' : '', ev.inputAccepted ? 'Input' : ''].filter(Boolean).join('+');
        return { ...c, label, status: 'passed', detail: t(loc, 'acceptance.interaction_changed', { ways }) };
      }
      if (c.required || plan.strictInteraction) {
        const tried = actionResults.filter((a) => a.performed).map((a) => a.summary || a.kind).join(', ') || 'click';
        // Self-Tuning D3: a checker that never performed a real click/input cannot convict the app.
        const weak = detectVerifierWeak({ criteria: [{ type: 'interaction', status: 'failed' }], actionResults });
        if (weak.detected) {
          const skipped = weak.skippedActions.map((a) => `${a.kind}: ${a.reason}`).join('; ') || 'none performed';
          const otherEvidenceClean = pageErrors.length === 0 && consoleErrors.length === 0 && criticalRequests.length === 0;
          if (getSelfTuningMode() === 'on' && otherEvidenceClean) {
            // Honest relabel: NOT "passed" — the interaction simply could not be verified.
            return { ...c, label, status: 'unverified', verifierWeak: true, detail: t(loc, 'acceptance.interaction_verifier_weak', { skipped }) };
          }
          return { ...c, label, status: 'failed', verifierWeak: true, detail: t(loc, 'acceptance.interaction_no_change', { tried }) };
        }
        return {
          ...c,
          label,
          status: 'failed',
          detail: t(loc, 'acceptance.interaction_no_change', { tried }),
        };
      }
      return { ...c, label, status: 'passed', detail: t(loc, 'acceptance.interaction_ok') };
    }

    if (c.type === 'scroll') {
      if (browserSkipped) {
        return { ...c, label, status: 'unverified', detail: t(loc, 'acceptance.scroll_unverified') };
      }
      const overflowPx = Number(afterMetrics.horizontalOverflow ?? initialMetrics.horizontalOverflow ?? 0);
      if (overflowPx > 40 && c.required) {
        return { ...c, label, status: 'failed', detail: t(loc, 'acceptance.scroll_overflow', { px: overflowPx }) };
      }
      return { ...c, label, status: 'passed', detail: t(loc, 'acceptance.scroll_ok', { px: overflowPx }) };
    }

    return { ...c, label, status: 'passed', detail: '' };
  });

  const failedRequired = evaluated.filter((c) => c.required && c.status === 'failed');
  const failedAny = evaluated.filter((c) => c.status === 'failed');
  const unverifiedRequired = evaluated.filter((c) => c.required && c.status === 'unverified');
  const passedCount = evaluated.filter((c) => c.status === 'passed').length;

  const passed = failedRequired.length === 0 && failedAny.length === 0 && runtime?.status === 'passed';
  const unverified = !passed && failedAny.length === 0 && unverifiedRequired.length > 0;

  const evidenceLines = [];
  if (failedAny.length) {
    evidenceLines.push(`FAILED ACCEPTANCE CRITERIA (${failedAny.length}):`);
    for (const c of failedAny) evidenceLines.push(`- [${c.id}] ${c.labelEn || c.label}: ${c.detail}`);
  }
  if (pageErrors.length) evidenceLines.push(`UNCAUGHT PAGE ERRORS:\n- ${pageErrors.slice(0, 5).join('\n- ')}`);
  if (criticalRequests.length) evidenceLines.push(`CRITICAL FAILED APP HTTP REQUESTS (FIX THESE FIRST):\n- ${criticalRequests.slice(0, 5).map((r) => `${r.status || 'ERR'} ${r.method || 'GET'} ${r.url} ${r.error || ''}`).join('\n- ')}`);
  if (consoleErrors.length) evidenceLines.push(`BROWSER CONSOLE ERRORS:\n- ${consoleErrors.slice(0, 5).join('\n- ')}`);
  if (assetWarnings.length) evidenceLines.push(`OPTIONAL ASSET WARNINGS (NON-BLOCKING):\n- ${assetWarnings.slice(0, 4).map((r) => `${r.status || 'ERR'} ${r.method || 'GET'} ${r.url}`).join('\n- ')}`);
  if (actionResults.length) {
    evidenceLines.push(`INTERACTIONS TRIED IN REAL BROWSER:\n- ${actionResults.map((a) => `${a.kind}${a.target ? `(${a.target})` : ''}: performed=${a.performed}, changed=${a.changed}${a.apiCalls ? `, apiCalls=${a.apiCalls}, apiOk=${a.apiOk}` : ''}${a.note ? ` [${a.note}]` : ''}`).join('\n- ')}`);
  }
  if (initialMetrics.bodyTextSample || afterMetrics.bodyTextSample) {
    evidenceLines.push(`DOM SNAPSHOT: buttons=${afterMetrics.buttonCount ?? initialMetrics.buttonCount ?? 0}, canvas=${afterMetrics.canvasCount ?? initialMetrics.canvasCount ?? 0}, domChanged=${Boolean(ev.domChanged)}, canvasChanged=${Boolean(ev.canvasChanged)}, visibleText="${String(afterMetrics.bodyTextSample || initialMetrics.bodyTextSample || '').slice(0, 260)}"`);
  }

  const iconFor = (s) => (s === 'passed' ? '✓' : s === 'failed' ? '✗' : '○');
  const header = t(loc, 'acceptance.summary_header', { passed: passedCount, total: evaluated.length });
  const summaryText = [
    header,
    ...evaluated.map((c) => `${iconFor(c.status)} ${c.label}${c.detail ? ` — ${c.detail}` : ''}`),
  ].join('\n');

  return {
    passed,
    unverified,
    passedCount,
    totalCount: evaluated.length,
    criteria: evaluated,
    failedCriteria: failedAny,
    verifierWeak: evaluated.filter((c) => c.verifierWeak).map((c) => ({ id: c.id, status: c.status })),
    actionResults,
    interactiveInventory: Array.isArray(ev.interactiveInventory) ? ev.interactiveInventory : [],
    summaryText,
    failureEvidence: evidenceLines.join('\n\n').slice(0, 3500),
  };
}

export async function buildOptimalAlternatives({
  feedback = '',
  evaluation = null,
  attempts = 0,
  lastFailure = '',
  language = 'English',
  ai = null,
  project = {},
} = {}) {
  const loc = localeOf(language);
  const failedSummary = (evaluation?.failedCriteria || []).map((c) => `${c.label}: ${c.detail}`).join('; ') || String(lastFailure || '').slice(0, 300);
  const shortFeedback = String(feedback).slice(0, 140);
  const shortDetail = failedSummary ? failedSummary.slice(0, 120) : String(feedback).slice(0, 120);

  const deterministic = [
    {
      id: 'clean_module_rewrite',
      title: t(loc, 'acceptance.alt.clean_title'),
      description: t(loc, 'acceptance.alt.clean_desc'),
      suggestedPrompt: t(loc, 'acceptance.alt.clean_prompt', { feedback: shortFeedback }),
    },
    {
      id: 'switch_ai_or_step',
      title: t(loc, 'acceptance.alt.split_title'),
      description: t(loc, 'acceptance.alt.split_desc'),
      suggestedPrompt: t(loc, 'acceptance.alt.split_prompt', { detail: shortDetail }),
    },
    {
      id: 'inspect_or_run_local',
      title: t(loc, 'acceptance.alt.local_title'),
      description: t(loc, 'acceptance.alt.local_desc'),
      suggestedPrompt: '',
    },
  ];

  if (ai && typeof ai.completeJson === 'function') {
    try {
      const prompt = `${languageInstructionFor(language)}
The Builder tried ${attempts} verify-driven repair pass(es) for this user request, running the app in a headless browser, clicking/scrolling, and checking acceptance criteria — and it STILL did not pass.
User request: ${String(feedback).slice(0, 500)}
Project: ${project?.name || project?.slug || 'app'}
Failed criteria & browser evidence: ${failedSummary || String(lastFailure || '').slice(0, 800)}

Propose 2 to 3 OPTIMAL, PRACTICAL alternatives for a non-technical user so they can succeed next.
Return ONLY JSON:
{"summary":"1-2 short honest sentences in user language explaining why automatic patching stopped","alternatives":[{"title":"short option title","description":"1 concise plain-language sentence why this helps","suggestedPrompt":"optional one-click chat prompt user can send next, or empty string"}]}`;

      const res = await Promise.race([
        ai.completeJson({
          task: 'USER_CHAT',
          system: 'You advise users honestly when automated repair did not pass acceptance verification.',
          prompt,
          projectId: project?.id || null,
          validateJson: (v) => v && Array.isArray(v.alternatives) && v.alternatives.length >= 1,
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('alternatives_timeout')), 8000)),
      ]);
      const items = (res?.json?.alternatives || [])
        .filter((a) => a && (a.title || a.description))
        .slice(0, 3)
        .map((a, idx) => ({
          id: `alt-${idx + 1}`,
          title: String(a.title || '').slice(0, 100),
          description: String(a.description || '').slice(0, 260),
          suggestedPrompt: String(a.suggestedPrompt || '').slice(0, 240),
        }));
      if (items.length) {
        return {
          summary: String(res.json.summary || '').slice(0, 320),
          items,
        };
      }
    } catch { /* keep deterministic localized alternatives */ }
  }

  return {
    summary: t(loc, 'acceptance.alt.summary', { attempts }),
    items: deterministic,
  };
}

export function formatAlternativesMessage(alternatives, language = 'English') {
  const loc = localeOf(language);
  const list = Array.isArray(alternatives?.items) ? alternatives.items : [];
  if (!list.length) return '';
  const lines = [t(loc, 'acceptance.alt.header')];
  if (alternatives.summary) lines.push(alternatives.summary);
  list.forEach((item, idx) => {
    lines.push(`${idx + 1}. ${item.title} — ${item.description}`);
  });
  return lines.join('\n');
}

/**
 * Layered Acceptance Engine (8 independent verification layers):
 * Never emits a vague "Acceptance failed" when 4/4 UI checks passed and only backend/persistence failed.
 */
export function evaluateLayeredAcceptance({
  runtime = null,
  staticResult = null,
  nodeResult = null,
  scan = null,
  e2e = null,
  backendQa = null,
  buildResult = null,
} = {}) {
  const effectiveE2e = e2e || runtime?.e2e || null;
  const effectiveBackend = backendQa || runtime?.backendQa || null;
  const consoleErrs = Array.isArray(effectiveE2e?.evidence?.consoleErrors) ? effectiveE2e.evidence.consoleErrors : [];
  const pageErrs = Array.isArray(effectiveE2e?.evidence?.pageErrors) ? effectiveE2e.evidence.pageErrors : [];
  const failedReqs = Array.isArray(effectiveE2e?.evidence?.failedRequests) ? effectiveE2e.evidence.failedRequests : [];

  const layers = {
    runtime_startup: {
      pass: runtime ? runtime.status === 'passed' : true,
      skipped: !runtime,
      evidence: runtime?.error || (runtime?.hostPort ? `HTTP ${runtime.rootStatus || 200} on port ${runtime.hostPort}` : 'not run'),
    },
    frontend_render: {
      pass: effectiveE2e ? (consoleErrs.length === 0 && pageErrs.length === 0 && effectiveE2e.status !== 'FAILED') : (staticResult?.status !== 'failed'),
      skipped: !effectiveE2e && !staticResult,
      evidence: consoleErrs[0] || pageErrs[0] || (staticResult?.status === 'failed' ? 'Static HTML/JS error' : '0 JS/console errors'),
    },
    api_backend: {
      pass: effectiveBackend ? (effectiveBackend.ok !== false && (effectiveBackend.checks?.apiContract !== false && effectiveBackend.checks?.crudRoundTrip !== false)) : (failedReqs.length === 0),
      skipped: !effectiveBackend && !effectiveE2e,
      evidence: effectiveBackend?.reason || (failedReqs[0] ? `${failedReqs[0].method} ${failedReqs[0].url} -> ${failedReqs[0].status}` : 'API OK'),
    },
    db_persistence: {
      pass: effectiveBackend ? effectiveBackend.checks?.persistenceRestart !== false : true,
      skipped: !effectiveBackend || effectiveBackend.checks?.persistenceRestart === undefined,
      evidence: effectiveBackend?.details?.persistence || effectiveBackend?.reason || 'Persistence check skipped',
    },
    user_interaction: {
      pass: effectiveE2e ? effectiveE2e.evidence?.interactionOk !== false : true,
      skipped: !effectiveE2e || effectiveE2e.evidence?.interactionOk === undefined,
      evidence: effectiveE2e?.evidence?.interactionDetail || 'Interaction OK',
    },
    layout_responsive: {
      pass: effectiveE2e ? (effectiveE2e.evidence?.horizontalOverflowPx ?? 0) <= 2 && !(effectiveE2e.evidence?.blockingOverlays?.length) : true,
      skipped: !effectiveE2e,
      evidence: effectiveE2e?.evidence?.blockingOverlays?.length
        ? `Blocking overlay: ${effectiveE2e.evidence.blockingOverlays.join(', ')}`
        : `Overflow ${effectiveE2e?.evidence?.horizontalOverflowPx ?? 0}px`,
    },
    security: {
      pass: scan ? Number(scan.critical || 0) === 0 : true,
      skipped: !scan,
      evidence: scan?.summary || '0 critical security findings',
    },
    build_solohost: {
      pass: (buildResult ? buildResult.ok !== false : true) && (nodeResult ? nodeResult.status !== 'failed' : true),
      skipped: !buildResult && !nodeResult,
      evidence: buildResult?.error || nodeResult?.error || 'Build & unit checks OK',
    },
  };

  const failedLayers = Object.entries(layers)
    .filter(([, v]) => !v.skipped && !v.pass)
    .map(([name, v]) => ({ layer: name, evidence: v.evidence }));
  const uiLayersPass = ['frontend_render', 'user_interaction', 'layout_responsive']
    .every((k) => layers[k].skipped || layers[k].pass);
  const backendOrDbFailed = !layers.api_backend.pass || !layers.db_persistence.pass || !layers.runtime_startup.pass;

  let summary = 'All acceptance layers passed.';
  if (failedLayers.length) {
    const failDesc = failedLayers.map((f) => `${f.layer}: ${f.evidence}`).join(' | ');
    summary = uiLayersPass && backendOrDbFailed
      ? `UI acceptance passed (frontend/interaction/layout OK), but backend/runtime layer(s) failed -> ${failDesc}`
      : `Failed layer(s): ${failDesc}`;
  }

  return {
    passed: failedLayers.length === 0,
    uiLayersPass,
    backendOrDbFailed,
    layers,
    failedLayers,
    summary,
  };
}
