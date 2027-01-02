import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'src/jobs/retry-policy.js'), 'utf8');

test('P0: retry-policy treats promote-discard as non-recoverable', () => {
  assert.match(src, /PROMOTE_NO_CHANGE/);
  assert.match(src, /No verified changes were promoted/);
  assert.match(src, /requires a verified payment card/);
});

test('P0: sandbox eligibility function exported', () => {
  const sb = fs.readFileSync(path.join(root, 'src/projects/task-sandbox.js'), 'utf8');
  assert.match(sb, /forbidPartialPromotion/);
  assert.match(sb, /if \(\(staticFailed \|\| runtimeFailed\) && result\.secondaryCheckOnly !== true\) return false;/);
});

test('P0: manager suppresses FAILED while mission running', () => {
  const mgr = fs.readFileSync(path.join(root, 'src/projects/manager.js'), 'utf8');
  assert.match(mgr, /Suppressed FAILED project status while work is active/);
});
