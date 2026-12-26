import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findUndefinedIdentifiers } from '../src/jobs/undef-check.js';
import { classifyTestOutcome, detectTestRunner, testRunnerGlobals } from '../src/testing/test-runner.js';

test('test runner globals are recognized without hiding real undefined names', () => {
  const code = 'describe("suite", () => { beforeEach(() => {}); test("works", () => { expect(realValue).toBe(1); }); });';
  const findings = findUndefinedIdentifiers(code, { extraGlobals: ['describe', 'beforeEach', 'test', 'expect'] });
  assert.deepEqual(findings.map((x) => x.name), ['realValue']);
  assert.ok(testRunnerGlobals({ runner: 'jest' }).includes('describe'));
});

test('zero Jest tests stay unverified even when the script uses passWithNoTests', () => {
  const result = classifyTestOutcome({ exitCode: 0, stdout: 'Test Suites: 0 total\nTests: 0 total', runnerInfo: { runner: 'jest', scriptBody: 'jest --passWithNoTests' } });
  assert.equal(result.unverified, true);
  assert.equal(result.status, 'NOT_AVAILABLE');
});

test('Jest config is recognized for syntax globals even when its test script is absent', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-config-'));
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { jest: '^30.0.0' } }));
    await fs.writeFile(path.join(dir, 'jest.config.js'), 'module.exports = {};');
    const info = await detectTestRunner(dir);
    assert.equal(info.runner, 'jest');
    assert.ok(testRunnerGlobals(info).includes('describe'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
