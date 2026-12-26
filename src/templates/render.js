/**
 * v1.25 — context-aware template variable substitution + syntax gate.
 *
 * `{{APP_NAME}}`-style placeholders used to be replaced with raw text, so an idea such as `user's phone` produced
 * `'Welcome to user's phone'` and a SyntaxError in the generated server. Values are now escaped for the exact
 * context they land in: HTML text, an HTML attribute, a JS/JSON string literal (matching the surrounding quote),
 * or a bare JS expression position (emitted as a JSON literal).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as acornParse } from 'acorn';

const PLACEHOLDER = /\{\{([A-Z][A-Z0-9_]*)\}\}/g;
const JS_EXT = /\.(?:m?js|cjs|jsx|ts|tsx)$/i;
const JSON_EXT = /\.json$/i;
const HTML_EXT = /\.(?:html?|svg|xml)$/i;
const MD_EXT = /\.(?:md|txt)$/i;

export function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Escape for the inside of a string literal delimited by `quote` (', " or `). */
export function escapeJsString(v, quote = '"') {
  let s = JSON.stringify(String(v ?? '')).slice(1, -1); // handles \ " newlines, control chars
  s = s.replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  if (quote === "'") s = s.replace(/'/g, "\\'").replace(/\\"/g, '"');
  if (quote === '`') s = s.replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/\\"/g, '"');
  return s;
}

/** Emit `value` where JS expects an expression: always a valid string literal. */
export function jsLiteral(v) {
  return escapeJsString(v, '"').replace(/^/, '"') + '"';
}

function singleLine(v) {
  return String(v ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function cleanSummaryForUi(v) {
  let s = singleLine(v);
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\s+-\s+/g, ' · ');
  if (s.length > 220) {
    const cut = s.slice(0, 220);
    const lastSpace = cut.lastIndexOf(' ');
    s = (lastSpace > 120 ? cut.slice(0, lastSpace) : cut).trim() + '…';
  }
  return s;
}

/** Replace placeholders in JS/JSON source, deciding per occurrence whether it sits inside a string literal. */
function renderJs(text, vars, { json = false } = {}) {
  let out = '';
  let i = 0;
  let quote = null; // current string delimiter
  let lineComment = false;
  let blockComment = false;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (lineComment) { out += ch; if (ch === '\n') lineComment = false; i += 1; continue; }
    if (blockComment) { out += ch; if (ch === '*' && next === '/') { out += '/'; i += 2; blockComment = false; continue; } i += 1; continue; }
    if (!quote && !json && ch === '/' && next === '/') { lineComment = true; out += ch; i += 1; continue; }
    if (!quote && !json && ch === '/' && next === '*') { blockComment = true; out += '/*'; i += 2; continue; }
    if (ch === '{' && next === '{') {
      PLACEHOLDER.lastIndex = i;
      const m = PLACEHOLDER.exec(text);
      if (m && m.index === i && Object.prototype.hasOwnProperty.call(vars, m[1])) {
        const v = vars[m[1]];
        out += quote ? escapeJsString(v, quote) : jsLiteral(v);
        i += m[0].length;
        continue;
      }
    }
    if (quote) {
      if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
      if (ch === quote) quote = null;
      out += ch; i += 1; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    out += ch; i += 1;
  }
  return out;
}

function renderHtml(text, vars) {
  // <script> bodies are JavaScript; everything else is HTML text/attribute context.
  const parts = text.split(/(<script\b[^>]*>[\s\S]*?<\/script>)/gi);
  return parts.map((part) => {
    const m = part.match(/^(<script\b[^>]*>)([\s\S]*?)(<\/script>)$/i);
    if (m) {
      const isJson = /type\s*=\s*["']application\/(?:ld\+)?json["']/i.test(m[1]);
      return m[1] + renderJs(m[2], vars, { json: isJson }) + m[3];
    }
    return part.replace(PLACEHOLDER, (all, key) => (Object.prototype.hasOwnProperty.call(vars, key) ? escapeHtml(key === 'APP_SUMMARY' ? cleanSummaryForUi(vars[key]) : singleLine(vars[key])) : all));
  }).join('');
}

export function renderTemplateText(text, relPath, vars = {}) {
  const name = String(relPath || '');
  if (JS_EXT.test(name)) return renderJs(text, vars);
  if (JSON_EXT.test(name)) return renderJs(text, vars, { json: true });
  if (HTML_EXT.test(name)) return renderHtml(text, vars);
  if (MD_EXT.test(name)) return text.replace(PLACEHOLDER, (all, key) => (Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '') : all));
  // yaml/css/env/sh/...: values must never break a line or a quoted scalar
  return text.replace(PLACEHOLDER, (all, key) => (Object.prototype.hasOwnProperty.call(vars, key) ? singleLine(vars[key]).replace(/["'`$\\]/g, '') : all));
}

/** Parse JS/MJS the way Node would load it (ESM first, then classic script). Returns null when valid. */
export function jsSyntaxError(source, file = 'file.js') {
  const isCjs = /\.cjs$/i.test(file);
  const attempts = isCjs ? ['script'] : ['module', 'script'];
  let firstErr = null;
  for (const sourceType of attempts) {
    try {
      acornParse(source, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowAwaitOutsideFunction: sourceType === 'module', allowReturnOutsideFunction: sourceType === 'script' });
      return null;
    } catch (err) { firstErr ??= err; }
  }
  return { message: String(firstErr?.message || firstErr), line: firstErr?.loc?.line || null, column: firstErr?.loc?.column ?? null };
}

/** Syntax-check every .js/.mjs/.cjs file in `files` (relative to `dir`). */
export async function checkSyntaxFiles(dir, files = []) {
  const errors = [];
  for (const rel of files) {
    if (!/\.(?:m?js|cjs)$/i.test(rel)) continue;
    const text = await fs.readFile(path.join(dir, rel), 'utf8').catch(() => null);
    if (text == null) continue;
    const err = jsSyntaxError(text, rel);
    if (err) errors.push({ file: rel, ...err });
  }
  return errors;
}

/** Last-resort in-place patch: re-render a file with plain, quote-free values so a bad idea text can never break it. */
export function sanitizedVars(vars = {}) {
  const out = {};
  for (const [k, v] of Object.entries(vars)) out[k] = singleLine(v).replace(/["'`\\$<>{}]/g, '').slice(0, 300);
  return out;
}
