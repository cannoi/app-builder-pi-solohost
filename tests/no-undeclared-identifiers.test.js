import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findUndefinedIdentifiers } from '../src/jobs/undef-check.js';

const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');

const PLAYWRIGHT_PAGE_EVAL_FILES = new Set([
  'engineering/browser/agent.js',
  'qa/browser/capabilities/a11y.js',
  'qa/browser/capabilities/actions.js',
  'qa/browser/capabilities/layout.js',
  'qa/browser/capabilities/screenshot.js',
  'qa/browser/capabilities/theme.js',
  'qa/browser/session.js',
  'testing/playwright.js',
]);

const BROWSER_EVAL_GLOBALS = [
  'window', 'document', 'navigator', 'getComputedStyle', 'CSS', 'location',
  'HTMLElement', 'Node', 'Element', 'Event', 'fetch', 'AbortController', 'performance',
];

function walkJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsFiles(full, out);
    else if (/\.(js|mjs)$/.test(ent.name)) out.push(full);
  }
  return out;
}

test('pipeline.js source does not contain identifier input', () => {
  const code = fs.readFileSync(path.join(srcRoot, 'jobs/pipeline.js'), 'utf8');
  assert.doesNotMatch(code, /\binput\b/);
});

test('field-gate.js has no identifier input', () => {
  const code = fs.readFileSync(path.join(srcRoot, 'release/field-gate.js'), 'utf8');
  assert.doesNotMatch(code, /\binput\b/);
});

test('all modules under src/ parse cleanly and have zero undeclared identifiers', async () => {
  const acorn = await import('acorn');
  const files = walkJsFiles(srcRoot);
  assert.ok(files.length > 20, 'expected all src modules to be scanned');
  const allFindings = [];
  for (const file of files) {
    const rel = path.relative(srcRoot, file).replace(/\\/g, '/');
    const code = fs.readFileSync(file, 'utf8');
    try {
      acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    } catch (err) {
      assert.fail(`Syntax parse error in src/${rel}: ${err.message}`);
    }
    const extraGlobals = PLAYWRIGHT_PAGE_EVAL_FILES.has(rel) ? BROWSER_EVAL_GLOBALS : [];
    const findings = findUndefinedIdentifiers(code, { extraGlobals });
    for (const f of findings) {
      allFindings.push(`src/${rel}:${f.line}:${f.column} (${f.name})`);
    }
  }
  assert.deepEqual(allFindings, [], `Undeclared identifiers found:\n${allFindings.join('\n')}`);
});

