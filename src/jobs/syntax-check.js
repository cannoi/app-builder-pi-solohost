/**
 * Fast, dependency-free syntax gate for proposed files (runs BEFORE anything is written).
 * JS/MJS/CJS via `node --check`, inline <script> inside HTML via `node --check`, JSON via JSON.parse.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findUndefinedIdentifiers } from './undef-check.js';
import { detectTestRunner, testRunnerGlobals } from '../testing/test-runner.js';

const exec = promisify(execFile);

function isFrontendScriptPath(rel = '') {
  return /(?:^|\/)(?:public|static|client|frontend|assets|dist)\//i.test(String(rel || '').replace(/\\/g, '/'));
}

function extractInlineScripts(html = '') {
  const blocks = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  let idx = 0;
  while ((m = re.exec(String(html || '')))) {
    idx += 1;
    const attrs = m[1] || '';
    const code = (m[2] || '').trim();
    if (!code) continue;
    // Skip non-JS script tags (e.g., application/ld+json, importmap) or external-only tags
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeMatch = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    const type = (typeMatch?.[1] || '').toLowerCase();
    if (type && !['text/javascript', 'application/javascript', 'module'].includes(type)) continue;
    const isModule = type === 'module';
    blocks.push({ idx, code, ext: isModule ? 'mjs' : 'js' });
  }
  return blocks;
}

export async function syntaxCheckFiles(files = [], { timeoutMs = 8000, sourceDir = null, runnerInfo = null } = {}) {
  const errors = [];
  const detectedRunner = runnerInfo || (sourceDir ? await detectTestRunner(sourceDir).catch(() => null) : null);
  const runnerGlobals = testRunnerGlobals(detectedRunner || {});
  let tmp = null;
  for (const f of files) {
    const rel = String(f?.path || '');
    const content = typeof f?.content === 'string' ? f.content : null;
    if (content == null) continue;
    if (/\.json$/i.test(rel)) {
      try { JSON.parse(content); } catch (e) { errors.push({ path: rel, kind: 'json', message: String(e.message).slice(0, 300) }); }
      continue;
    }
    if (/\.(?:js|mjs|cjs)$/i.test(rel)) {
      if (!tmp) tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-syntax-'));
      const file = path.join(tmp, `${errors.length}-${path.basename(rel)}`);
      await fs.writeFile(file, content, 'utf8');
      let syntaxFailed = false;
      try {
        await exec(process.execPath, ['--check', file], { timeout: timeoutMs });
      } catch (e) {
        syntaxFailed = true;
        const msg = String(e.stderr || e.message || '').split('\n').filter(Boolean).slice(0, 4).join(' | ').replace(file, rel);
        errors.push({ path: rel, kind: 'js', message: msg.slice(0, 400) });
      }
      if (!syntaxFailed && !isFrontendScriptPath(rel)) {
        const undefs = findUndefinedIdentifiers(content, { extraGlobals: runnerGlobals });
        for (const u of undefs.slice(0, 5)) {
          errors.push({
            path: rel,
            kind: 'js-undef',
            line: u.line,
            name: u.name,
            message: `ReferenceError risk at ${rel}:${u.line}: "${u.name}" is not defined`,
          });
        }
      }
      continue;
    }
    if (/\.html?$/i.test(rel)) {
      const blocks = extractInlineScripts(content);
      for (const blk of blocks) {
        if (!tmp) tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-syntax-'));
        const file = path.join(tmp, `${errors.length}-inline-${blk.idx}.${blk.ext}`);
        await fs.writeFile(file, blk.code, 'utf8');
        try {
          await exec(process.execPath, ['--check', file], { timeout: timeoutMs });
        } catch (e) {
          const msg = String(e.stderr || e.message || '').split('\n').filter(Boolean).slice(0, 4).join(' | ').replace(file, `${rel} <script #${blk.idx}>`);
          errors.push({ path: rel, kind: 'html-script', message: msg.slice(0, 400) });
        }
      }
    }
  }
  if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  return { ok: errors.length === 0, errors };
}

export function describeSyntaxErrors(errors = []) {
  return errors.slice(0, 6).map((e) => `- ${e.path}: ${e.message}`).join('\n');
}

/**
 * Anti-Truncate Guard: refuses full-file overwrites (`write_file` / `batch_write_files`) that shrink
 * existing non-trivial code files (>3KB) by more than 25% or drop declared helpers that remain referenced.
 */
export function checkAntiTruncateGuard({ path: relPath = '', before = null, after = '', request = '', allowTemplateRedesign = false } = {}) {
  const rel = String(relPath || '').replace(/\\/g, '/');
  if (!rel || typeof before !== 'string') return { ok: true };
  if (!/\.(?:js|mjs|cjs|ts|tsx|jsx|html?|css)$/i.test(rel)) return { ok: true };
  if (/(?:rewrite\s+from\s+scratch|viết\s+lại\s+từ\s+đầu|reset\s+file|replace\s+entire\s+file)/i.test(String(request || ''))) {
    return { ok: true };
  }

  const beforeBytes = Buffer.byteLength(before, 'utf8');
  if (beforeBytes < 3000) return { ok: true };
  const afterStr = String(after ?? '');
  const afterBytes = Buffer.byteLength(afterStr, 'utf8');
  const isStarterUiRedesign = Boolean(
    allowTemplateRedesign
    && /^(?:public\/)?(?:index\.html|styles\.css|tokens\.css|components\.css|layout\.css|app\.js)$/i.test(rel),
  );
  if (isStarterUiRedesign) {
    const minBytes = /\.css$/i.test(rel) ? 300 : 800;
    if (afterBytes >= minBytes) return { ok: true };
  }
  const shrinkRatio = (beforeBytes - afterBytes) / beforeBytes;

  if (shrinkRatio > 0.25) {
    const shrinkPct = Math.round(shrinkRatio * 100);
    return {
      ok: false,
      code: 'ANTI_TRUNCATE_SHRINK',
      shrinkPct,
      beforeBytes,
      afterBytes,
      message: `ANTI_TRUNCATE_GUARD: Refusing full overwrite of "${rel}" (${beforeBytes} -> ${afterBytes} bytes, -${shrinkPct}%). Use search_replace for targeted edits so existing code is preserved.`,
    };
  }

  if (/\.(?:js|mjs|cjs)$/i.test(rel)) {
    const missingSymbols = [];
    // Check `$` / `$$` shorthand helpers declared in `before` and still called in `after`
    for (const sh of ['$', '$$']) {
      const esc = sh.replace(/\$/g, '\\$');
      const hadDecl = new RegExp(`(?:const|let|var)\\s+${esc}\\s*=|function\\s+${esc}\\s*\\(`).test(before);
      const hasDecl = new RegExp(`(?:const|let|var)\\s+${esc}\\s*=|function\\s+${esc}\\s*\\(`).test(afterStr);
      const stillCalled = new RegExp(`(?:^|[^\\w.$])${esc}\\s*\\(`).test(afterStr);
      if (hadDecl && !hasDecl && stillCalled) missingSymbols.push(sh);
    }
    // Check named top-level / shared functions dropped while still referenced
    for (const m of before.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_][\w$]{2,})\s*\(/g)) {
      const fn = m[1];
      if (missingSymbols.includes(fn)) continue;
      const reDecl = new RegExp(`(?:function\\s+${fn}\\s*\\(|(?:const|let|var)\\s+${fn}\\s*=)`);
      const reCall = new RegExp(`\\b${fn}\\s*\\(`);
      if (!reDecl.test(afterStr) && reCall.test(afterStr)) {
        missingSymbols.push(fn);
      }
    }
    if (missingSymbols.length > 0) {
      return {
        ok: false,
        code: 'ANTI_TRUNCATE_MISSING_SYMBOLS',
        missingSymbols,
        message: `ANTI_TRUNCATE_GUARD: Refusing overwrite of "${rel}" because previously declared helper(s) [${missingSymbols.join(', ')}] were removed while still called. Restore declarations or use search_replace.`,
      };
    }
  }

  return { ok: true };
}

/**
 * Check parity between IDs declared in HTML files and IDs queried via getElementById('...'),
 * document.querySelector('#...'), or $('#...') / $$('#...') in frontend JS.
 * Ignores IDs dynamically created in JS (e.g., id="foo" inside templates or el.id = 'foo').
 */
export function checkHtmlJsIdParity(files = [], { minMissingCount = 3, minMissingRatio = 0.3, strict = false } = {}) {
  const htmlIds = new Set();
  const dynamicIds = new Set();
  const jsFiles = [];
  let htmlCount = 0;

  for (const f of files || []) {
    const rel = String(f?.path || '').replace(/\\/g, '/');
    const content = typeof f?.content === 'string' ? f.content : '';
    if (!content) continue;
    if ((/\.html?$/i.test(rel) && isFrontendScriptPath(rel)) || /^index\.html?$/i.test(rel)) {
      htmlCount += 1;
      for (const m of content.matchAll(/\bid\s*=\s*["']([a-zA-Z0-9_:-]+)["']/g)) {
        htmlIds.add(m[1]);
      }
    } else if (/\.(?:js|mjs)$/i.test(rel) && (isFrontendScriptPath(rel) || !rel.includes('/'))) {
      jsFiles.push({ rel, content });
      for (const m of content.matchAll(/\bid\s*=\s*["'\\]+([a-zA-Z0-9_:-]+)["'\\]+/g)) {
        dynamicIds.add(m[1]);
      }
      for (const m of content.matchAll(/\.id\s*=\s*["']([a-zA-Z0-9_:-]+)["']/g)) {
        dynamicIds.add(m[1]);
      }
    }
  }

  if (htmlCount === 0 || jsFiles.length === 0 || htmlIds.size === 0) {
    return { ok: true, skipped: true, htmlIdsCount: htmlIds.size, totalJsIds: 0, missingIds: [], missingRatio: 0 };
  }

  const queriedIds = new Map();
  for (const jf of jsFiles) {
    for (const m of jf.content.matchAll(/document\.getElementById\(\s*["']([a-zA-Z0-9_:-]+)["']\s*\)/g)) {
      const id = m[1];
      if (!queriedIds.has(id)) queriedIds.set(id, jf.rel);
    }
    for (const m of jf.content.matchAll(/(?:document\.querySelector(?:All)?|(?<![A-Za-z0-9_.$])\$\$?)\(\s*["']#([a-zA-Z][a-zA-Z0-9_:-]*)["']\s*\)/g)) {
      const id = m[1];
      if (!queriedIds.has(id)) queriedIds.set(id, jf.rel);
    }
  }

  const totalJsIds = queriedIds.size;
  const missingIds = [];
  for (const [id, file] of queriedIds.entries()) {
    if (!htmlIds.has(id) && !dynamicIds.has(id)) {
      missingIds.push({ id, file });
    }
  }
  const missingRatio = totalJsIds > 0 ? missingIds.length / totalJsIds : 0;
  const severeMismatch = strict
    ? missingIds.length >= 1
    : (missingIds.length >= minMissingCount && missingRatio >= minMissingRatio);

  return {
    ok: !severeMismatch,
    skipped: false,
    htmlIdsCount: htmlIds.size,
    totalJsIds,
    missingIds: missingIds.map((x) => x.id),
    missingByFile: missingIds,
    missingRatio: Number(missingRatio.toFixed(3)),
    message: severeMismatch
      ? `HTML/JS DOM ID mismatch: ${missingIds.length}/${totalJsIds} IDs referenced by JS are missing from HTML (${missingIds.slice(0, 8).map((x) => `${x.id} (${x.file})`).join(', ')}). Update HTML and JS together.`
      : '',
  };
}

export function describeIdParityErrors(parity) {
  if (!parity || parity.ok) return '';
  return parity.message || `Missing DOM IDs: ${(parity.missingIds || []).slice(0, 8).join(', ')}`;
}

export default { syntaxCheckFiles, describeSyntaxErrors, checkAntiTruncateGuard, checkHtmlJsIdParity, describeIdParityErrors };
