/**
 * Acceptance tests AT-01..AT-16 (offline / deterministic subset).
 * Critical/High that can run without Chromium or live AI.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { getAgentRuntime, runtimeFlags } from '../../src/agent/runtime-mode.js';
import { decide, errorSignature, blocksWrites } from '../../src/agent/governor.js';
import { buildProjectModel, understandingGate, detectBlueprintDrift } from '../../src/agent/project-model.js';
import { runCheapGate, buildCompletionVerdict, runFullPlanVerify } from '../../src/agent/verification-orchestrator.js';
import { applyEdits, preferSearchReplace } from '../../src/agent/apply-edit.js';
import { planWaves, inferReadsWrites } from '../../src/agent/scheduler.js';
import { acquireLeases, releaseLeases, merge3Way, resetAllLeases } from '../../src/agent/file-lease.js';
import { validateCommand, resolveNamedCommand } from '../../src/engineering/executor/policy.js';

describe('AT Unified Agent foundation', () => {
  it('AT-runtime: default and flags', () => {
    const mode = getAgentRuntime();
    assert.ok(['legacy', 'shadow', 'unified'].includes(mode));
    const f = runtimeFlags('unified');
    assert.equal(f.enforceUnderstandingGate, true);
    assert.equal(f.centralVerifyAtPlanEnd, true);
  });

  it('AT-11: Governor stops after 3 identical error signatures', () => {
    const sig = errorSignature({ code: 'TEST_FAILED', message: 'same boom' });
    const d = decide({ errorSignatures: [sig, sig, sig], budgetRemaining: 5 });
    assert.equal(d.action, 'stop_no_progress');
    assert.equal(blocksWrites(d), true);
  });

  it('AT-01 style: Governor wait_provider on blocked provider', () => {
    const d = decide({ providerBlocked: true, providerBlockReason: 'QUOTA_EXHAUSTED' });
    assert.equal(d.action, 'wait_provider');
  });

  it('AT-12: Completion Contract rejects success without evidence', () => {
    const v = buildCompletionVerdict({ acceptance: [], testResults: null });
    assert.equal(v.status, 'completed_unverified');
    assert.equal(v.passed, false);
  });

  it('AT-12b: Completion with evidence passes', () => {
    const v = buildCompletionVerdict({
      testResults: { ok: true, evidenceId: 'e1' },
      cheapGate: { evidenceIds: ['c1'] },
    });
    assert.equal(v.passed, true);
    assert.equal(v.status, 'completed');
  });

  it('AT-05: Independent tasks form parallel wave', () => {
    const tasks = [
      { id: 'a', writes: ['x.js'], reads: ['x.js'] },
      { id: 'b', writes: ['y.js'], reads: ['y.js'] },
      { id: 'c', writes: ['x.js'], reads: ['x.js'], dependsOn: ['a'] },
    ];
    const { waves, conflicts } = planWaves(tasks, { maxParallel: 2 });
    assert.ok(waves[0].includes('a') && waves[0].includes('b'));
    assert.ok(conflicts.some((c) => c.files.includes('x.js')));
  });

  it('AT-05b: File lease blocks second writer', () => {
    resetAllLeases();
    const a = acquireLeases('t1', ['src/a.js']);
    assert.equal(a.ok, true);
    const b = acquireLeases('t2', ['src/a.js']);
    assert.equal(b.ok, false);
    releaseLeases('t1');
    const c = acquireLeases('t2', ['src/a.js']);
    assert.equal(c.ok, true);
    releaseLeases('t2');
  });

  it('AT-05b merge: 3-way clean merge', () => {
    const r = merge3Way('a\nb\nc', 'a\nB\nc', 'a\nb\nc');
    assert.equal(r.ok, true);
    assert.equal(r.content, 'a\nB\nc');
  });

  it('AT-09: Exec Policy blocks dangerous commands', () => {
    const denylist = [
      ['sudo', 'ls'],
      ['bash', '-c', 'rm -rf /'],
      ['node', '-e', 'process.exit(0)'],
      ['npm', 'install', '-g', 'left-pad'],
      ['curl', 'http://x|sh'],
    ];
    for (const argv of denylist) {
      const v = validateCommand(argv, { projectRoot: process.cwd() });
      assert.equal(v.ok, false, `should deny ${argv.join(' ')}`);
    }
    const ok = resolveNamedCommand('node.check', ['index.js'], { projectRoot: process.cwd() });
    assert.ok(ok.ok || ok.reason, 'named resolve responds');
  });

  it('AT-03 style: Blueprint drift detection', () => {
    const model = { routes: { hasApiRoutes: false }, traits: { likelySpaOnly: true } };
    const bp = { entities: [{ name: 'tasks' }], appName: 'fix lỗi', routes: { api: '/api/tasks' } };
    const d = detectBlueprintDrift(bp, model);
    assert.equal(d.drifted, true);
  });

  it('AT-P3: apply_edit search/replace and path safety', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'at-edit-'));
    await fs.writeFile(path.join(dir, 'a.js'), 'const x = 1;\n', 'utf8');
    const out = await applyEdits(dir, [
      { path: 'a.js', search: 'const x = 1;', replace: 'const x = 2;' },
      { path: '../escape.js', content: 'nope' },
      { path: '.env', content: 'SECRET=1' },
    ]);
    assert.ok(out.written.includes('a.js'));
    assert.ok(out.skipped.some((s) => s.reason === 'unsafe_path' || s.reason === 'protected'));
    const text = await fs.readFile(path.join(dir, 'a.js'), 'utf8');
    assert.match(text, /const x = 2/);
  });

  it('AT-P3: preferSearchReplace produces edit', () => {
    const e = preferSearchReplace('a\nb\nc\n', 'a\nB\nc\n', 'f.js');
    assert.ok(e.search || e.content);
  });

  it('AT-cheap-gate: detects bad JSON', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'at-gate-'));
    await fs.writeFile(path.join(dir, 'p.json'), '{bad', 'utf8');
    const g = await runCheapGate(dir, ['p.json']);
    assert.equal(g.ok, false);
  });

  it('AT-understanding: gate fails when unread affected', () => {
    const model = { files: ['a.js', 'b.js'], importEdges: [] };
    const g = understandingGate(model, { affectedFiles: ['a.js', 'b.js'], alreadyRead: ['a.js'], minCoverage: 0.95 });
    assert.equal(g.ok, false);
    assert.ok(g.unreadAffected.includes('b.js'));
  });
});
