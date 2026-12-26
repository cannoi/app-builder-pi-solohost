/**
 * v1.39.6 — UI Data Reality & State-Property Mismatch Guard.
 *
 * Prevents "4/4 passed / mission_done" when real database/API records exist
 * but fail to render on screen due to undefined state properties (e.g.
 * `state.activeCategory` declared while `state.category === 'all'` is read,
 * causing 0 items to render in MilkTeaGo).
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const UI_SCRIPTS = ['public/app.js', 'public/main.js', 'public/script.js', 'app.js'];

function extractObjectKeys(objBody = '') {
  const keys = new Set();
  // Match top-level keys inside `const state = { key: val, ... }`
  let depth = 0;
  let token = '';
  let inStr = null;
  let escaped = false;
  for (let i = 0; i < objBody.length; i += 1) {
    const ch = objBody[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') { depth += 1; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0) {
      if (ch === ':') {
        const m = token.trim().match(/^['"]?([A-Za-z_$][A-Za-z0-9_$]*)['"]?$/);
        if (m) keys.add(m[1]);
        token = '';
      } else if (ch === ',') {
        token = '';
      } else {
        token += ch;
      }
    }
  }
  return keys;
}

function findMatchingBrace(text, openIndex) {
  let depth = 0;
  let inStr = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function similarKey(missing, declaredKeys) {
  const mLow = missing.toLowerCase();
  if (mLow.length < 4) return null;
  for (const dk of declaredKeys) {
    const dLow = dk.toLowerCase();
    if (dLow === mLow) continue;
    if (dLow.includes(mLow) || mLow.includes(dLow)) return dk;
  }
  return null;
}

/**
 * Detect mismatches where `const state = { activeCategory: 'all' }` declares one name
 * while comparison logic reads an undeclared sibling like `state.category === 'all'`.
 */
export function detectStatePropertyMismatches(jsText = '', relPath = 'public/app.js') {
  const src = String(jsText || '');
  const m = /\b(?:const|let|var)\s+state\s*=\s*\{/.exec(src);
  if (!m) return [];
  const openIdx = src.indexOf('{', m.index);
  if (openIdx < 0) return [];
  const closeIdx = findMatchingBrace(src, openIdx);
  if (closeIdx < 0) return [];
  const declared = extractObjectKeys(src.slice(openIdx + 1, closeIdx));
  if (declared.size === 0) return [];

  const mismatches = [];
  const seen = new Set();
  const cmpRe = /\bstate\.([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:===|!==|==|!=)/g;
  let cm;
  while ((cm = cmpRe.exec(src))) {
    const prop = cm[1];
    if (declared.has(prop) || seen.has(prop)) continue;
    const twin = similarKey(prop, declared);
    if (!twin) continue;
    seen.add(prop);
    const line = src.slice(0, cm.index).split('\n').length;
    mismatches.push({
      file: relPath,
      line,
      readProperty: prop,
      declaredProperty: twin,
      message: `${relPath}:${line} reads state.${prop}, which is not declared in initial state (did you mean state.${twin}?).`,
    });
  }
  return mismatches;
}

/**
 * Cross-check real API/DB record counts against rendered DOM list item count.
 */
export function evaluateDataRenderedOnDom({ apiCount = null, domItemCount = null, emptyStateVisible = false } = {}) {
  if (apiCount == null || domItemCount == null) {
    return { ok: true, applicable: false, reason: 'missing live API or DOM count' };
  }
  const apiN = Number(apiCount);
  const domN = Number(domItemCount);
  if (!Number.isFinite(apiN) || !Number.isFinite(domN)) {
    return { ok: true, applicable: false, reason: 'non-numeric count' };
  }
  if (apiN > 0 && (domN === 0 || emptyStateVisible)) {
    return {
      ok: false,
      applicable: true,
      code: 'DATA_NOT_RENDERED_ON_UI',
      apiCount: apiN,
      domItemCount: domN,
      reason: `Backend/DB has ${apiN} record(s), but the rendered UI shows ${domN} item(s).`,
    };
  }
  return {
    ok: true,
    applicable: true,
    apiCount: apiN,
    domItemCount: domN,
    reason: `UI renders ${domN} item(s) for ${apiN} backend record(s).`,
  };
}

/**
 * Static + optional live-count UI data reality check for Builder verification gate.
 */
export async function checkUiDataReality(sourceDir, { apiCount = null, domItemCount = null, emptyStateVisible = false } = {}) {
  const mismatches = [];
  let checkedFiles = 0;
  for (const rel of UI_SCRIPTS) {
    const abs = path.join(sourceDir, rel);
    const text = await fs.readFile(abs, 'utf8').catch(() => null);
    if (text == null) continue;
    checkedFiles += 1;
    mismatches.push(...detectStatePropertyMismatches(text, rel));
  }
  const domCheck = evaluateDataRenderedOnDom({ apiCount, domItemCount, emptyStateVisible });
  if (mismatches.length > 0) {
    return {
      ok: false,
      applicable: true,
      code: 'STATE_PROPERTY_MISMATCH',
      mismatches,
      domCheck,
      checkedFiles,
      reason: mismatches.map((x) => x.message).join(' | '),
    };
  }
  if (domCheck.applicable && !domCheck.ok) {
    return {
      ok: false,
      applicable: true,
      code: domCheck.code || 'DATA_NOT_RENDERED_ON_UI',
      mismatches: [],
      domCheck,
      checkedFiles,
      reason: domCheck.reason,
    };
  }
  return {
    ok: true,
    applicable: checkedFiles > 0 || domCheck.applicable,
    code: null,
    mismatches: [],
    domCheck,
    checkedFiles,
    reason: domCheck.applicable ? domCheck.reason : `checked ${checkedFiles} UI script(s), no state-property mismatches`,
  };
}
