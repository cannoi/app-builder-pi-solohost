#!/usr/bin/env node
/**
 * Language-neutrality lint check (v1.58.7, P1)
 *
 * Scans priority control-logic files under src/ for natural-language keyword
 * regexes, isVi/isVietnamese branches, or Unicode script detection.
 * Compares against docs/audits/language-neutrality-inventory.json so existing
 * audited legacy occurrences are tracked truthfully while ANY NEW natural-language
 * control branch fails CI/lint.
 *
 * Usage:
 *   node scripts/lint-language-neutrality.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const BASELINE_PATH = path.join(ROOT, 'docs', 'audits', 'language-neutrality-inventory.json');

const TARGETS = [
  'src/ai/intent-interpreter.js',
  'src/panel/service.js',
  'src/panel/brief.js',
  'src/panel/change-spec.js',
  'src/panel/intent.js',
  'src/scripts/ops.js',
  'src/projects/generator.js',
  'src/templates/first-run-quality.js',
  'src/jobs/pipeline.js',
  'src/jobs/acceptance.js',
  'src/agent/skills-loader.js',
  'src/testing/intent-test-generator.js',
  'src/ai/language.js',
];

const PATTERNS = [
  { kind: 'isVi-branch', re: /\b(isVi|isVietnamese|is_vi)\b/ },
  { kind: 'unicode-script-detect', re: /\\u00[c-f]|\\u1e[a-f]|\\u3040|\\u4e00|\\u0600|\\u0900|\\u0e00|\[àáạảã|đĐ/i },
  { kind: 'nl-keyword-regex', re: /\/[^/\n]*(?:tạo|sửa|xóa|thêm|cập nhật|ứng dụng|trang chủ|đăng nhập|giỏ hàng|create|build|fix|improve|upgrade|deploy|delete|update|resume|cancel)[^/\n]*\/[gimsuy]*/i },
];

function scanFile(relFile) {
  const full = path.join(ROOT, relFile);
  if (!fs.existsSync(full)) return [];
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    for (const p of PATTERNS) {
      if (p.re.test(line)) {
        hits.push({ file: relFile, line: i + 1, kind: p.kind, snippet: trimmed.slice(0, 120) });
        break;
      }
    }
  }
  return hits;
}

const filesToScan = [...TARGETS];
const recipeDir = path.join(ROOT, 'src/agent/recipes');
if (fs.existsSync(recipeDir)) {
  for (const name of fs.readdirSync(recipeDir)) {
    if (name.endsWith('.js')) filesToScan.push(`src/agent/recipes/${name}`);
  }
}

const current = [];
for (const f of filesToScan) current.push(...scanFile(f));

const baseline = fs.existsSync(BASELINE_PATH)
  ? JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
  : { byFile: {} };
const baselineCounts = baseline.byFile || {};

const currentCounts = {};
for (const hit of current) {
  currentCounts[hit.file] = (currentCounts[hit.file] || 0) + 1;
}

const regressions = [];
for (const [file, count] of Object.entries(currentCounts)) {
  const allowed = Number(baselineCounts[file] || 0);
  if (count > allowed) {
    regressions.push({ file, allowed, count, added: count - allowed });
  }
}

console.log(JSON.stringify({
  ok: regressions.length === 0,
  totalMatches: current.length,
  baselineTotal: Number(baseline.total || 0),
  regressions,
}, null, 2));

if (regressions.length > 0) {
  process.exitCode = 1;
}
