import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runBrowserAgent } from '../src/runner/playwright-runner.js';
import { planNextAction } from '../src/planner/planner.js';

function serve(html) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(html); });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/` }));
  });
}

let chromiumOk = true;
try { const { chromium } = await import('playwright'); const b = await chromium.launch(); await b.close(); } catch { chromiumOk = false; }

test('planner surfaces adapter-swallowed provider errors instead of looping on a dead model', async () => {
  await assert.rejects(
    planNextAction({ llmComplete: async () => ({ error: 'quota exceeded', code: 'AI_QUOTA' }), goal: 'click', url: 'http://x/', observation: {} }),
    (e) => e.code === 'AI_QUOTA',
  );
});

test('runBrowserAgent returns structured navigation_failed instead of throwing', { skip: !chromiumOk }, async () => {
  const r = await runBrowserAgent({ url: 'http://127.0.0.1:1/', timeoutMs: 3000, captureScreenshot: false });
  assert.equal(r.ok, false);
  assert.equal(r.failureClass, 'navigation_failed');
});

test('runBrowserAgent keeps working (heuristics) when the AI planner is out of quota; verdict is about the page, not the model', { skip: !chromiumOk }, async () => {
  const { srv, url } = await serve('<!doctype html><title>t</title><body><h1>Hello</h1><button id="b">Save</button></body>');
  try {
    let llmCalls = 0;
    const r = await runBrowserAgent({
      url, mode: 'action', goal: 'Click the Save button', maxSteps: 4, captureScreenshot: false,
      steps: ['click Save'],
      llmComplete: async () => { llmCalls += 1; throw Object.assign(new Error('quota exceeded'), { code: 'AI_QUOTA' }); },
    });
    assert.equal(r.ok, true, r.summary);
    assert.ok(llmCalls <= 1, `dead model must be called at most once, got ${llmCalls}`);
  } finally { srv.close(); }
});

test('runBrowserAgent reports planner degradation when the model dies mid-run', { skip: !chromiumOk }, async () => {
  const { srv, url } = await serve('<!doctype html><title>t</title><body><h1>Hello</h1><button id="b">Save</button></body>');
  try {
    const r = await runBrowserAgent({
      url, mode: 'action', goal: 'Explore the page', maxSteps: 3, captureScreenshot: false,
      llmComplete: async () => { throw Object.assign(new Error('The provider is temporarily unavailable.'), { code: 'AI_UNAVAILABLE' }); },
    });
    assert.ok(r.plannerDegraded, 'plannerDegraded must be reported');
    assert.equal(r.plannerDegraded.code, 'AI_UNAVAILABLE');
    assert.equal(r.ok, true, r.summary);
  } finally { srv.close(); }
});

import { normalizeBrowserAgentEvidence } from '../../../src/engineering/browser/browser-agent-integration.js';
import { runBrowserRepairLoop } from '../../../src/engineering/browser/browser-repair-loop.js';

test('normalizeBrowserAgentEvidence keeps failureClass / plannerDegraded and flags NAVIGATION_FAILED', () => {
  const n = normalizeBrowserAgentEvidence({
    ok: false, failureClass: 'navigation_failed', summary: 'Browser could not open http://x/: refused',
    errors: { navigationError: 'net::ERR_CONNECTION_REFUSED' }, plannerDegraded: { code: 'AI_QUOTA' },
  });
  assert.equal(n.failureClass, 'navigation_failed');
  assert.equal(n.plannerDegraded.code, 'AI_QUOTA');
  assert.ok(n.errors.some((e) => e.code === 'NAVIGATION_FAILED'));
});

test('runBrowserRepairLoop stops with navigation_failed and never calls the AI repair when the page cannot be opened', { skip: !chromiumOk }, async () => {
  let repairCalls = 0;
  const r = await runBrowserRepairLoop({
    url: 'http://127.0.0.1:1/', maxRepairAttempts: 3,
    aiRepair: async () => { repairCalls += 1; return { applied: true }; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.stopReason, 'navigation_failed');
  assert.equal(repairCalls, 0);
});

test('runBrowserRepairLoop stops with provider_unavailable (not repair_failed) when the repair model is out of quota', { skip: !chromiumOk }, async () => {
  const { srv, url } = await serve('<!doctype html><title>t</title><body><script>throw new Error("boom")</script><h1>x</h1></body>');
  try {
    const r = await runBrowserRepairLoop({
      url, maxRepairAttempts: 3,
      aiRepair: async () => { throw Object.assign(new Error('quota exceeded'), { code: 'AI_QUOTA' }); },
    });
    assert.equal(r.ok, false);
    assert.equal(r.stopReason, 'provider_unavailable');
    assert.equal(r.providerCode, 'AI_QUOTA');
  } finally { srv.close(); }
});
