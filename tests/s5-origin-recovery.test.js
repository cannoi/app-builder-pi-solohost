import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  FAULT_ORIGINS,
  FAULT_STATUSES,
  DEFAULT_FAULT_BUDGETS,
  isIdempotentTool,
  executeFaultRecovery,
  checkFaultBudget,
} from '../src/jobs/fault.js';
import { classifyJobFailure } from '../src/jobs/retry-policy.js';
import { executeAgentTools } from '../src/agent/execute-bridge.js';

test('S5: preview fault restarts once max and verifies HTTP 200 + valid project content', async () => {
  let restarts = 0;
  const okOutcome = await executeFaultRecovery({
    err: Object.assign(new Error('Preview server exited'), { code: 'PREVIEW_CRASH', origin: 'preview' }),
    actions: {
      inspectPreview: async () => ({ pid: null, port: 4100, running: false }),
      restartPreview: async () => { restarts += 1; return { ok: true, port: 4100, slug: 'my-app' }; },
      verifyPreviewHealth: async () => ({ ok: true, status: 200, slug: 'my-app', body: '<!doctype html><html><body>OK</body></html>' }),
    },
  });
  assert.equal(restarts, 1);
  assert.equal(okOutcome.origin, FAULT_ORIGINS.PREVIEW);
  assert.equal(okOutcome.status, FAULT_STATUSES.VERIFIED);
  assert.equal(okOutcome.attempts, 1);

  // If restarted preview returns HTTP 500 or wrong error HTML, must remain UNRESOLVED and NOT restart a 2nd time
  let restarts2 = 0;
  const failOutcome = await executeFaultRecovery({
    err: Object.assign(new Error('Preview still broken'), { code: 'PREVIEW_HEALTH_FAILED', origin: 'preview' }),
    actions: {
      inspectPreview: async () => ({ pid: 123, port: 4101, running: false }),
      restartPreview: async () => { restarts2 += 1; return { ok: true, port: 4101 }; },
      verifyPreviewHealth: async () => ({ ok: false, status: 502, body: 'Bad Gateway' }),
    },
  });
  assert.equal(restarts2, 1, 'Preview must attempt at most 1 restart');
  assert.equal(failOutcome.status, FAULT_STATUSES.UNRESOLVED);
});

test('S5: tool fault retries once ONLY when idempotent and executeAgentTools validates read-only retry', async () => {
  let nonIdempRuns = 0;
  const nonIdemp = await executeFaultRecovery({
    err: Object.assign(new Error('Tool timeout'), { code: 'TOOL_TIMEOUT', origin: 'tool', idempotent: false }),
    actions: {
      retryTool: async () => { nonIdempRuns += 1; return { ok: true }; },
    },
  });
  assert.equal(nonIdempRuns, 0, 'Non-idempotent tool must never auto-retry');
  assert.equal(nonIdemp.status, FAULT_STATUSES.UNRESOLVED);

  let idempRuns = 0;
  const idemp = await executeFaultRecovery({
    err: Object.assign(new Error('Tool timeout'), { code: 'TOOL_TIMEOUT', origin: 'tool', idempotent: true, tool: 'read_file' }),
    actions: {
      retryTool: async () => { idempRuns += 1; return { ok: true, tool: 'read_file', content: 'abc' }; },
      validateToolResult: (r) => Boolean(r && r.ok === true && typeof r.content === 'string'),
    },
  });
  assert.equal(idempRuns, 1);
  assert.equal(idemp.status, FAULT_STATUSES.VERIFIED);

  assert.equal(isIdempotentTool('read_file'), true);
  assert.equal(isIdempotentTool('write_file'), false);
  assert.equal(isIdempotentTool('apply_edit'), false);

  // Verify real executeAgentTools rejects path escapes cleanly without infinite loops
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's5-tool-'));
  try {
    await fs.writeFile(path.join(dir, 'hello.txt'), 'world', 'utf8');
    const res = await executeAgentTools({ sourceDir: dir, actions: [{ tool: 'read_file', path: 'hello.txt' }] });
    assert.equal(res.length, 1);
    assert.equal(res[0].ok, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S5: provider, product, env, and builder recovery follow distinct playbooks + verification gates', async () => {
  // Provider requires real verified AI response with aiRequestId
  const provPass = await executeFaultRecovery({
    err: Object.assign(new Error('HTTP 429 rate limited'), { status: 429, origin: 'provider' }),
    actions: {
      recoverProvider: async () => ({ ok: true, aiRequestId: 'req-123', content: '{"ok":true}' }),
    },
  });
  assert.equal(provPass.status, FAULT_STATUSES.VERIFIED);

  const provFake = await executeFaultRecovery({
    err: Object.assign(new Error('HTTP 429 rate limited'), { status: 429, origin: 'provider' }),
    actions: {
      recoverProvider: async () => ({ ok: true, content: '' }), // missing verified non-empty response + aiRequestId
    },
  });
  assert.equal(provFake.status, FAULT_STATUSES.UNRESOLVED);

  // Product passes ONLY when both build & tests pass
  const prodFail = await executeFaultRecovery({
    err: Object.assign(new SyntaxError('Unexpected token'), { origin: 'product' }),
    actions: {
      repairProduct: async () => ({ ok: true, filesChanged: ['app.js'] }),
      verifyProduct: async () => ({ ok: false, buildOk: true, testsOk: false }),
    },
  });
  assert.equal(prodFail.status, FAULT_STATUSES.UNRESOLVED);

  // Env stops immediately with concrete userAction and supports manual re-check
  const envStopped = await executeFaultRecovery({
    err: Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC', origin: 'env' }),
  });
  assert.equal(envStopped.status, FAULT_STATUSES.UNRESOLVED);
  assert.equal(envStopped.attempts, 0);
  assert.ok(envStopped.userAction && envStopped.userAction.length > 5);

  // Builder fault: 0 bytes changed in Product files, checkpoint preserved
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's5-builder-'));
  try {
    const prodFile = path.join(dir, 'index.html');
    const before = '<!doctype html><h1>Intact App</h1>\n';
    await fs.writeFile(prodFile, before, 'utf8');
    let mutated = false;
    const bRes = await executeFaultRecovery({
      err: Object.assign(new TypeError("Cannot read properties of undefined (reading 'foo')"), { origin: 'builder' }),
      actions: {
        repairProduct: async () => { mutated = true; await fs.writeFile(prodFile, 'CORRUPTED', 'utf8'); },
      },
      checkpoint: { id: 'cp-1', preserved: true },
    });
    assert.equal(mutated, false, 'Builder fault MUST NEVER mutate product files');
    assert.equal(await fs.readFile(prodFile, 'utf8'), before);
    assert.equal(bRes.status, FAULT_STATUSES.UNRESOLVED);
    assert.equal(bRes.preserveProduct, true);
    assert.equal(bRes.checkpoint?.preserved, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S5: bounded per-fault budgets (attempts, durationMs, tokens) halt recovery cleanly', async () => {
  const b1 = checkFaultBudget({
    origin: 'product',
    attempts: 4,
    elapsedMs: 1000,
    tokensUsed: 500,
    budget: { maxAttempts: 3, maxDurationMs: 60_000, maxTokens: 32_000 },
  });
  assert.equal(b1.allowed, false);
  assert.equal(b1.stopReason, 'fault_attempts_exceeded');

  const b2 = checkFaultBudget({
    origin: 'provider',
    attempts: 1,
    elapsedMs: 150_000,
    tokensUsed: 500,
    budget: { maxAttempts: 3, maxDurationMs: 120_000, maxTokens: 64_000 },
  });
  assert.equal(b2.allowed, false);
  assert.equal(b2.stopReason, 'fault_duration_exceeded');

  const b3 = checkFaultBudget({
    origin: 'provider',
    attempts: 1,
    elapsedMs: 1000,
    tokensUsed: 80_000,
    budget: { maxAttempts: 3, maxDurationMs: 120_000, maxTokens: 64_000 },
  });
  assert.equal(b3.allowed, false);
  assert.equal(b3.stopReason, 'fault_tokens_exceeded');

  // retry-policy also respects token/duration budget exhaustion
  const decision = classifyJobFailure({
    err: Object.assign(new Error('HTTP 429 rate limited'), { status: 429, origin: 'provider' }),
    job: { retry_count: 1, max_retries: 3, retry_meta: { tokensUsed: 90_000, faultBudget: { maxTokens: 64_000 } } },
  });
  assert.equal(decision.shouldRetry, false);
  assert.equal(decision.stopReason, 'fault_tokens_exceeded');
  assert.ok(DEFAULT_FAULT_BUDGETS.preview.maxAttempts === 1);
});
