import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { verifyUnifiedProject } from '../src/agent/stages/verification.js';
import { runUnifiedAgentTask } from '../src/agent/unified-runtime.js';

const project = { id: 'verification-project', slug: 'verification-project', dir: '/tmp/verification-project' };

test('Unified verification runs syntax + preview HTTP checks and only passes with concrete evidence', async () => {
  const calls = [];
  const result = await verifyUnifiedProject({
    project,
    projects: {},
    checks: [{ id: 'only-a-file-check', type: 'files_changed' }],
    runTool: async (action) => {
      calls.push(action.tool);
      if (action.tool === 'syntax_check') return { ok: true, status: 'PASS', data: { checked: 2, failed: [] } };
      if (action.tool === 'start_preview') return { ok: true, status: 'PASS', port: 31881, url: 'http://127.0.0.1:31881/' };
      if (action.tool === 'preview_request') return { ok: true, status: 'PASS', httpStatus: 200, contentType: 'application/json', bodySnippet: '{"ok":true}' };
      return { ok: false, status: 'NOT_TESTED' };
    },
  });
  assert.deepEqual(calls, ['syntax_check', 'start_preview', 'preview_request']);
  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.checks.length, 2);
  assert.equal(result.evidenceIds.length, 2);
});

test('Unified verification returns NOT_TESTED when preview cannot start; it never treats missing runtime as PASS', async () => {
  const result = await verifyUnifiedProject({
    project,
    projects: {},
    checks: [],
    runTool: async (action) => {
      if (action.tool === 'syntax_check') return { ok: true, status: 'PASS' };
      if (action.tool === 'start_preview') return { ok: false, status: 'NOT_AVAILABLE', code: 'PREVIEW_START_UNAVAILABLE' };
      throw new Error('preview_request must not run without preview');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.verdict, 'NOT_TESTED');
  assert.equal(result.overallStatus, 'NOT_TESTED');
});

test('Unified verification records HTTP failure even when syntax passes', async () => {
  const result = await verifyUnifiedProject({
    project,
    projects: {},
    checks: [],
    runTool: async (action) => {
      if (action.tool === 'syntax_check') return { ok: true, status: 'PASS' };
      if (action.tool === 'start_preview') return { ok: true, status: 'PASS', port: 31881 };
      if (action.tool === 'preview_request') return { ok: false, status: 'FAIL', httpStatus: 500, error: 'HTTP 500' };
      return { ok: false, status: 'NOT_TESTED' };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.checks.some((c) => c.status === 'FAIL'), true);
});

test('Evidence IDs alone cannot override a failed verification verdict', async () => {
  const result = await runUnifiedAgentTask({
    mode: 'CREATE',
    request: 'Create a gallery',
    handlers: {
      CODE_EXECUTION: async () => ({ ok: true, filesChanged: ['src/server.js'] }),
      VERIFICATION: async () => ({ ok: true, verified: false, verdict: 'FAIL', overallStatus: 'FAIL', evidenceIds: ['stale-old-pass'] }),
      FEEDBACK_REASONING: async () => ({ retry: false, status: 'failed', decision: 'STOP_AFTER_FAILED_CHECK' }),
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.verificationStatus, 'FAIL');
  assert.equal(result.taskOutcome.status, 'FAILED');
});


test('Unified verification reaches a real local HTTP endpoint and captures its response evidence', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'verification-fixture' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const result = await verifyUnifiedProject({
    project,
    projects: {},
    checks: [],
    projectDiscovery: { routes: [{ route: '/health' }] },
    runTool: async (action) => {
      if (action.tool === 'syntax_check') return { ok: true, status: 'PASS' };
      if (action.tool === 'start_preview') return { ok: true, status: 'PASS', port, url: `http://127.0.0.1:${port}/` };
      if (action.tool === 'preview_request') {
        const response = await fetch(`http://127.0.0.1:${port}${action.path}`);
        return { ok: response.ok, status: response.ok ? 'PASS' : 'FAIL', httpStatus: response.status, bodySnippet: await response.text() };
      }
      return { ok: false, status: 'NOT_TESTED' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.checks.find((c) => c.type === 'http')?.httpStatus, 200);
  assert.match(result.checks.find((c) => c.type === 'http')?.evidence?.bodySnippet || '', /verification-fixture/);
});


test('Unsupported planned verification checks remain NOT_TESTED instead of being silently dropped', async () => {
  const result = await verifyUnifiedProject({
    project,
    projects: {},
    checks: [{ id: 'browser-flow', type: 'browser', action: 'test-app' }],
    runTool: async (action) => {
      if (action.tool === 'syntax_check') return { ok: true, status: 'PASS' };
      if (action.tool === 'start_preview') return { ok: true, status: 'PASS', port: 31881 };
      if (action.tool === 'preview_request') return { ok: true, status: 'PASS', httpStatus: 200 };
      return { ok: false, status: 'NOT_TESTED' };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.verdict, 'NOT_TESTED');
  assert.equal(result.checks.some((c) => c.id === 'browser-flow' && c.status === 'NOT_TESTED'), true);
});
