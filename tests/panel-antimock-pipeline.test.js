import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { deterministicEvaluate, PanelEvaluator } from '../src/panel/evaluator.js';
import { buildAcceptanceMatrix, summarizeAcceptanceMatrix } from '../src/panel/acceptance-matrix.js';
import { runStaticTests } from '../src/testing/engine.js';
import { fingerprintError, classifyLayer } from '../src/dare/fingerprint.js';
import { buildPanelChatSystem } from '../src/panel/prompts.js';
import { PanelIntake } from '../src/panel/intake.js';
import { openDb } from '../src/storage/db.js';
import { PanelMemory } from '../src/panel/memory.js';

test('PanelEvaluator.deterministicEvaluate rejects tasks with failing backendContract even when status is passed', () => {
  const evalFail = deterministicEvaluate(
    { id: 't1', kind: 'code', title: 'Implement CRUD' },
    {
      status: 'passed',
      filesChanged: ['public/index.html'],
      checks: [{ name: 'static', pass: true }],
      backendContract: {
        ok: false,
        status: 'FAIL',
        issueCodes: ['LOCALSTORAGE_DATA_TRAP'],
        summary: 'Backend contract violation (LOCALSTORAGE_DATA_TRAP): stores tasks in localStorage.',
      },
      summary: 'Implemented UI',
    },
  );
  assert.equal(evalFail.resolved, false);
  assert.match(evalFail.reason, /LOCALSTORAGE_DATA_TRAP|backend/i);

  const evalPass = deterministicEvaluate(
    { id: 't1', kind: 'code', title: 'Implement CRUD' },
    {
      status: 'passed',
      filesChanged: ['src/server.js', 'public/index.html'],
      checks: [
        { name: 'static', pass: true },
        { name: 'backend_contract', pass: true },
      ],
      backendContract: {
        ok: true,
        status: 'PASS',
        issueCodes: [],
        summary: 'Real backend persistence (sqlite) verified.',
      },
      summary: 'Implemented SQLite CRUD',
    },
  );
  assert.equal(evalPass.resolved, true);
  assert.equal(evalPass.decision, 'passed');
});

test('buildAcceptanceMatrix adds MUST gate backend:real_persistence_contract and blocks approval on mock data', () => {
  const mission = {
    id: 'm1',
    title: 'Inventory tracker',
    goal: 'Build real SQLite inventory tracker',
    tasks: [
      { id: 't1', title: 'Build API & UI', kind: 'code', status: 'passed', acceptance: ['Saves to DB'], result: { status: 'passed', filesChanged: ['server.js'], checks: [{ name: 'static', pass: true }] } },
    ],
  };

  const failRows = buildAcceptanceMatrix(mission, {
    backendContract: {
      ok: false,
      applicable: true,
      status: 'FAIL',
      issueCodes: ['SERVER_MEMORY_ONLY_TRAP'],
      metrics: { persistenceType: 'none' },
      summary: 'Server stores items in volatile RAM array.',
    },
  });
  const failRow = failRows.find((r) => r.id === 'backend:real_persistence_contract');
  assert.ok(failRow);
  assert.equal(failRow.level, 'MUST');
  assert.equal(failRow.status, 'FAIL');
  const failSummary = summarizeAcceptanceMatrix(failRows);
  assert.equal(failSummary.mechanicalOk, false);
  assert.equal(failSummary.fullPass, false);

  const passRows = buildAcceptanceMatrix(mission, {
    backendContract: {
      ok: true,
      applicable: true,
      status: 'PASS',
      issueCodes: [],
      metrics: { persistenceType: 'sqlite' },
      summary: 'SQLite verified',
    },
  });
  const passRow = passRows.find((r) => r.id === 'backend:real_persistence_contract');
  assert.equal(passRow?.status, 'PASS');
  assert.equal(summarizeAcceptanceMatrix(passRows).fullPass, true);
});

test('runStaticTests fails on mock localStorage app and fingerprintError maps contract violation to SOURCE_ERROR', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-static-mock-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'mock-shop', version: '1.0.0', scripts: { start: 'node server.js' } }), 'utf8');
  await fs.writeFile(path.join(dir, 'README.md'), '# Mock Shop\n', 'utf8');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\n', 'utf8');
  await fs.writeFile(path.join(dir, '.env.example'), 'PORT=8080\n', 'utf8');
  await fs.writeFile(path.join(dir, 'server.js'), 'import http from "node:http"; http.createServer((q,s)=>{if(q.url==="/health")return s.end("ok");}).listen(8080);', 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'index.html'), `
    <form id="order-form"><button type="submit">Place Order</button></form>
    <script>
      const orders = JSON.parse(localStorage.getItem('orders') || '[]');
      document.getElementById('order-form').addEventListener('submit', () => {
        orders.push({ id: 1 });
        localStorage.setItem('orders', JSON.stringify(orders));
      });
    </script>
  `, 'utf8');

  const st = await runStaticTests(dir);
  assert.equal(st.status, 'failed');
  const contractCheck = st.checks.find((c) => c.name === 'Backend API & real persistence contract');
  assert.equal(contractCheck?.ok, false);
  assert.match(contractCheck?.detail || '', /LOCALSTORAGE_DATA_TRAP/);

  const fp = fingerprintError(contractCheck.detail);
  assert.equal(fp, 'BACKEND_CONTRACT_VIOLATION');
  assert.equal(classifyLayer(fp), 'SOURCE_ERROR');
});

test('Preserved core guarantees: 9-language Panel system prompt, manual approval default (ask), and PanelEvaluator SOURCE_ERROR classification', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-preserve-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const mem = new PanelMemory({ db });
  const ws = mem.getWorkspace('proj_preserve');
  assert.equal(ws.autonomyLevel, 'ask', 'Manual Mission approval gate must stay default (ask)');

  const sysVi = buildPanelChatSystem({ language: 'Vietnamese', toolsEnabled: true, allowMissions: true });
  assert.match(sysVi, /Reply to the user in Vietnamese/i);
  assert.match(sysVi, /BACKEND-CONTRACT RULE/i);
  assert.match(sysVi, /Never claim an issue is fixed/i);

  const evaluator = new PanelEvaluator();
  const evalOut = await evaluator.evaluate({
    mission: { id: 'm1', language: 'Vietnamese', budget: { maxAttemptsPerTask: 2, maxReplans: 2 }, usage: {} },
    task: { id: 't1', title: 'Wire DB', kind: 'code', attempts: 0, spec: {} },
    result: {
      status: 'failed',
      errors: [{ code: 'LOCALSTORAGE_DATA_TRAP', message: 'localStorage stores orders client-side' }],
      checks: [{ name: 'backend_contract', pass: false }],
      filesChanged: ['public/index.html'],
    },
  });
  assert.equal(evalOut.resolved, true);
  assert.equal(evalOut.incident?.layer, 'SOURCE_ERROR');

  assert.equal(typeof PanelIntake, 'function');
});
