import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPythonEngine, getPythonEngineStats, shutdownPythonWorker } from '../src/engineering/python-engine.js';
import { createApp, listen } from '../src/http.js';
import { buildUnifiedProjectStatus } from '../src/quality/unified-status.js';
import { AcceptanceState } from '../src/projects/acceptance-status.js';

describe('P1/P2 Optimizations', () => {
  it('reuses warm persistent Python engineering worker for repeated calls and cleans up cleanly', async () => {
    try {
      const first = await runPythonEngine('health', {});
      assert.equal(first.ok, true);
      const t0 = performance.now();
      for (let i = 0; i < 5; i++) {
        const res = await runPythonEngine('health', {});
        assert.equal(res.ok, true);
      }
      const elapsedMs = performance.now() - t0;
      const st = getPythonEngineStats();
      assert.ok(st.workerCalls >= 5, `expected workerCalls >= 5, got ${st.workerCalls}`);
      assert.ok(elapsedMs < 250, `expected 5 warm worker calls < 250ms, got ${elapsedMs.toFixed(1)}ms`);
    } finally {
      shutdownPythonWorker();
    }
  });

  it('rejects oversized non-multipart JSON payloads (>4MB) to protect Pi SoloHost RAM', async () => {
    const pub = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-bodycap-'));
    const app = createApp();
    app.post('/api/echo', (req, res) => res.json({ bytes: req.rawBody?.length || 0 }));
    const server = listen(app, { port: 0, bind: '127.0.0.1', publicDir: pub, cfg: { accessPassword: '' }, log: { info() {}, warn() {}, error() {} } });
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();
    try {
      const big = JSON.stringify({ data: 'x'.repeat(5 * 1024 * 1024) });
      const res = await fetch(`http://127.0.0.1:${port}/api/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: big,
      });
      assert.equal(res.status, 413, `expected 413 for 5MB JSON, got ${res.status}`);
    } finally {
      server.close();
      fs.rmSync(pub, { recursive: true, force: true });
    }
  });

  it('reconciles AcceptanceState, PreviewReadiness, and DoneGate in buildUnifiedProjectStatus', () => {
    const okStatus = buildUnifiedProjectStatus({
      projectStatus: 'READY',
      missionStatus: 'completed',
      jobStatus: 'completed',
      qa: { passed: true, runtime: 'passed', static: 'passed' },
      acceptance: { productAccepted: true },
      previewReadiness: { previewReady: true, previewStatus: 'ready', htmlChars: 2400, checklist: { ok: true } },
    });
    assert.equal(okStatus.acceptanceState, AcceptanceState.PRODUCT_ACCEPTED);
    assert.equal(okStatus.canClaimDone, true);

    const blockedHtml = buildUnifiedProjectStatus({
      projectStatus: 'READY',
      missionStatus: 'completed',
      jobStatus: 'completed',
      qa: { passed: true, runtime: 'passed', static: 'passed' },
      acceptance: { productAccepted: true },
      previewReadiness: { previewReady: false, previewStatus: 'incomplete_ui', htmlChars: 0, checklist: { ok: false } },
    });
    assert.equal(blockedHtml.acceptanceState, AcceptanceState.VERIFICATION_INCOMPLETE);
    assert.equal(blockedHtml.canClaimDone, false);
  });
});
