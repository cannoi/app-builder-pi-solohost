/**
 * Strict "Done" Gate ("Cổng Xong") for App Builder for Pi SoloHost v1.42 (P2).
 *
 * Truthfulness rules:
 * - Only marks `PASS` when actually verified with real evidence.
 * - Any unchecked or unavailable browser/runtime criterion is strictly `NOT_TESTED` ("chưa kiểm"),
 *   NEVER falsely marked `PASS` ("xong").
 * - Allowed statuses: PASS | FAIL | BLOCKED | NOT_TESTED.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { shortLangCode } from '../shared/everyday-copy.js';
import { extractUserAcceptanceChecklist } from '../panel/brief.js';

export const GATE_STATUS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  BLOCKED: 'BLOCKED',
  NOT_TESTED: 'NOT_TESTED',
});

function normStatus(v) {
  if (v === true || String(v).toUpperCase() === 'PASS') return GATE_STATUS.PASS;
  if (v === false || String(v).toUpperCase() === 'FAIL') return GATE_STATUS.FAIL;
  if (String(v).toUpperCase() === 'BLOCKED') return GATE_STATUS.BLOCKED;
  return GATE_STATUS.NOT_TESTED;
}

export function evaluateDoneGate({
  serverStarted = null,
  crud = null, // { create, view, edit, delete, reloadPersists }
  consoleErrors = null, // array of error strings, or null if not tested
  mobileUsable = null, // boolean | null (390x844 check)
  briefCriteria = [], // [{ label, status }]
  language = 'en',
} = {}) {
  const lang = shortLangCode(language);
  const checks = [
    {
      id: 'server_boot',
      label: lang === 'vi' ? 'App khởi động được' : lang === 'id' ? 'Aplikasi berjalan' : 'App starts cleanly',
      status: normStatus(serverStarted),
    },
    {
      id: 'crud_flow',
      label: lang === 'vi' ? 'Luồng chính (thêm → xem → sửa → xóa → tải lại)' : lang === 'id' ? 'Alur utama (tambah → lihat → ubah → hapus → muat ulang)' : 'Core flow (create → view → edit → delete → reload)',
      status: crud && typeof crud === 'object'
        ? (crud.create && crud.view && crud.edit && crud.delete && crud.reloadPersists
          ? GATE_STATUS.PASS
          : (crud.create === false || crud.view === false || crud.edit === false || crud.delete === false || crud.reloadPersists === false
            ? GATE_STATUS.FAIL
            : GATE_STATUS.NOT_TESTED))
        : GATE_STATUS.NOT_TESTED,
    },
    {
      id: 'console_clean',
      label: lang === 'vi' ? 'Không lỗi console' : lang === 'id' ? 'Tidak ada error console' : 'Zero console errors',
      status: Array.isArray(consoleErrors)
        ? (consoleErrors.length === 0 ? GATE_STATUS.PASS : GATE_STATUS.FAIL)
        : GATE_STATUS.NOT_TESTED,
    },
    {
      id: 'mobile_390',
      label: lang === 'vi' ? 'Dùng tốt trên điện thoại (390×844)' : lang === 'id' ? 'Nyaman di ponsel (390×844)' : 'Usable on phone (390×844)',
      status: normStatus(mobileUsable),
    },
  ];

  for (let i = 0; i < (Array.isArray(briefCriteria) ? briefCriteria.length : 0); i++) {
    const c = briefCriteria[i];
    checks.push({
      id: `brief_${i + 1}`,
      label: String(c?.label || c?.text || c || `Criterion ${i + 1}`).slice(0, 100),
      status: normStatus(c?.status),
    });
  }

  const failed = checks.filter((c) => c.status === GATE_STATUS.FAIL);
  const blocked = checks.filter((c) => c.status === GATE_STATUS.BLOCKED);
  const notTested = checks.filter((c) => c.status === GATE_STATUS.NOT_TESTED);

  let verdict = GATE_STATUS.PASS;
  if (failed.length > 0) verdict = GATE_STATUS.FAIL;
  else if (blocked.length > 0) verdict = GATE_STATUS.BLOCKED;
  else if (notTested.length > 0) verdict = GATE_STATUS.NOT_TESTED;

  const labelText = verdict === GATE_STATUS.PASS
    ? (lang === 'vi' ? 'Xong' : lang === 'id' ? 'Selesai' : 'Done')
    : verdict === GATE_STATUS.FAIL
      ? (lang === 'vi' ? 'Chưa đạt' : lang === 'id' ? 'Belum lolos' : 'Failed')
      : verdict === GATE_STATUS.BLOCKED
        ? (lang === 'vi' ? 'Đang bị chặn' : lang === 'id' ? 'Terhambat' : 'Blocked')
        : (lang === 'vi' ? 'Chưa kiểm' : lang === 'id' ? 'Belum diuji' : 'Not tested');

  return {
    ok: verdict === GATE_STATUS.PASS,
    verdict,
    label: labelText,
    checks,
    counts: {
      pass: checks.filter((c) => c.status === GATE_STATUS.PASS).length,
      fail: failed.length,
      blocked: blocked.length,
      notTested: notTested.length,
    },
  };
}

/**
 * Repair strategy guard: allow at most 2 attempts with the exact same strategy.
 */
export function shouldSwitchRepairStrategy(attempts = [], strategy = '') {
  const same = (Array.isArray(attempts) ? attempts : []).filter((a) => a && a.strategy === strategy).length;
  return same >= 2;
}

/**
 * Evaluate domain-level acceptance against the user's original idea (P0-A anti-false-done).
 * Inspects actual generated HTML/CSS/JS/server files for domain drift, leftover CRM copy,
 * requested gallery/booking/contact UI, requested CSS color tokens, and untouched starter state.
 */
export async function evaluateDomainAcceptance(sourceDir, { idea = '', meta = null, language = '' } = {}) {
  const checklist = extractUserAcceptanceChecklist(idea, { language });
  const readOpt = (rel) => fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => '');
  const [indexHtml, stylesCss, appJs, serverJs] = await Promise.all([
    readOpt('public/index.html'),
    readOpt('public/styles.css'),
    readOpt('public/app.js'),
    readOpt('src/server.js'),
  ]);
  const uiBlob = `${indexHtml}\n${appJs}`;
  const fullBlob = `${uiBlob}\n${stylesCss}\n${serverJs}`;
  const lowerFull = fullBlob.toLowerCase();
  const lowerUi = uiBlob.toLowerCase();
  const issues = [];
  const checks = [];

  const untouched = meta?.originalTemplateUntouched === true && meta?.appCustomized !== true;
  if (untouched) {
    issues.push('template_untouched');
    checks.push({ id: 'original_template_untouched', status: GATE_STATUS.FAIL, detail: 'Starter template was not customized for the user idea.' });
  } else {
    checks.push({ id: 'original_template_untouched', status: GATE_STATUS.PASS });
  }

  if (checklist.domain === 'portfolio' && !checklist.explicitCrm) {
    const hasCrmLeftover = /contacts\s*&\s*pipeline|\/api\/contacts\b|sales\s*pipeline|crm\s*workspace/i.test(fullBlob);
    checks.push({
      id: 'no_crm_leftovers',
      status: hasCrmLeftover ? GATE_STATUS.FAIL : GATE_STATUS.PASS,
      detail: hasCrmLeftover ? 'CRM leftover copy/routes found in portfolio app.' : undefined,
    });
    if (hasCrmLeftover) issues.push('domain_drift_portfolio_as_crm');
  }

  if (checklist.wantsGallery) {
    const hasGallery = /gallery|b[ộo]\s*s[ưu]u\s*t[ậa]p|lightbox|albums?|photo-grid|gallery-grid|<figure\b|portfolio-grid/i.test(lowerUi);
    checks.push({
      id: 'has_gallery',
      status: hasGallery ? GATE_STATUS.PASS : GATE_STATUS.FAIL,
      detail: hasGallery ? undefined : 'Requested gallery/photo collection section is missing.',
    });
    if (!hasGallery) issues.push('missing_requested_gallery');
  }

  if (checklist.wantsBookingOrContact) {
    const hasForm = /<form\b/i.test(indexHtml)
      && /(booking|contact|inquiry|li[êe]n\s*h[ệe]|[đd][ặa]t\s*l[ịi]ch|schedule|email|message)/i.test(lowerFull);
    checks.push({
      id: 'has_booking_or_contact_form',
      status: hasForm ? GATE_STATUS.PASS : GATE_STATUS.FAIL,
      detail: hasForm ? undefined : 'Requested contact/booking form is missing.',
    });
    if (!hasForm) issues.push('missing_requested_contact_form');
  }

  if (checklist.requestedColors.length > 0) {
    const cssVars = `${stylesCss}\n${indexHtml}`;
    const hasColorToken = /--(?:primary|accent|brand|bg)[\s\S]{0,80}:/i.test(cssVars);
    const hexMatch = checklist.requestedColors.filter((c) => c.startsWith('#')).some((hx) => cssVars.toLowerCase().includes(hx));
    checks.push({
      id: 'color_token_present',
      status: (hasColorToken || hexMatch) ? GATE_STATUS.PASS : GATE_STATUS.NOT_TESTED,
      detail: (hasColorToken || hexMatch) ? undefined : `Requested color (${checklist.requestedColors.join(', ')}) not verified in CSS variables.`,
    });
  }

  return {
    ok: issues.length === 0,
    domain: checklist.domain,
    archetype: checklist.archetype,
    originalTemplateUntouched: untouched,
    issues,
    checks,
    checklist,
  };
}

