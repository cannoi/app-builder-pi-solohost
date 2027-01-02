import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AIProviderHub } from '../src/ai/hub/hub.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { computeProjectPreviewReadiness } from '../src/projects/preview-readiness.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';

async function makeTempHub({ aiUsageLevel = 'paid', autoTier = 'max', freeOnly = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1570-hub-'));
  const mem = {
    aiHub: {
      aiUsageLevel,
      autoTier,
      freeOnly,
      routingMode: 'AUTO',
      allowPaidFallback: aiUsageLevel === 'paid',
      lockPreferredModel: false,
      connections: [
        {
          id: 'or-conn-1',
          provider: 'openrouter',
          status: 'VERIFIED',
          healthState: 'HEALTHY',
          credentialRef: 'or-cred-1',
          verifiedModel: 'liquid/lfm-3-1.7b:free',
          models: [
            {
              id: 'liquid/lfm-3-1.7b:free',
              verified: true,
              available: true,
              isFree: true,
              pricingTiers: 'FREE',
              contextWindow: 32768,
              pricing: { prompt: 0, completion: 0 },
              capabilities: { toolCalls: true, jsonMode: true, streaming: true },
            },
            {
              id: 'openrouter/free',
              verified: false,
              available: true,
              isFree: true,
              pricingTiers: 'FREE',
              contextWindow: 64000,
              pricing: { prompt: 0, completion: 0 },
              capabilities: { toolCalls: true, jsonMode: true, streaming: true },
            },
            {
              id: 'deepseek/deepseek-v4.1-flash',
              verified: false,
              available: true,
              isFree: false,
              pricingTiers: 'PAID',
              contextWindow: 131072,
              pricing: { prompt: 0.00000005, completion: 0.00000024 },
              capabilities: { toolCalls: true, jsonMode: true, streaming: true },
            },
            {
              id: 'qwen/qwen3-coder-flash',
              verified: false,
              available: true,
              isFree: false,
              pricingTiers: 'PAID',
              contextWindow: 131072,
              pricing: { prompt: 0.0000002, completion: 0.0000009 },
              capabilities: { toolCalls: true, jsonMode: true, streaming: true },
            },
            {
              id: 'anthropic/claude-sonnet-5.6',
              verified: false,
              available: true,
              isFree: false,
              pricingTiers: 'PAID',
              contextWindow: 200000,
              pricing: { prompt: 0.000002, completion: 0.00001 },
              capabilities: { toolCalls: true, jsonMode: true, streaming: true },
            },
          ],
        },
      ],
    },
  };
  const db = {
    setting: (k, fb = null) => (k in mem ? mem[k] : fb),
    setSetting: (k, v) => { mem[k] = v; },
    listAiRequests: () => [],
  };
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {}, debug() {} } });
  hub.key = () => 'sk-or-test-key-redacted-0001';

  return { dir, db, hub };
}

test('AIProviderHub in paid/max mode ranks paid coding models ahead of openrouter/free & 1.7b:free across planning/editing/eval/test tasks', async () => {
  const { hub, db } = await makeTempHub({ aiUsageLevel: 'paid', autoTier: 'max', freeOnly: false });
  const cur = db.setting('aiHub');
  db.setSetting('aiHub', { ...cur, allowPaidFallback: false });

  for (const task of ['PANEL_PLANNING', 'AGENT_EDIT', 'PANEL_EVAL', 'INTENT_FUNCTIONAL_TEST']) {
    const picks = hub.candidates(task, '', { includeFallbacks: true, requireTools: task === 'AGENT_EDIT' });
    assert.ok(picks.length >= 2, `${task} should have multiple routed candidates`);
    const top = picks[0];
    assert.notEqual(top.model, 'liquid/lfm-3-1.7b:free', `${task} must not pick 1.7b:free first in paid mode`);
    assert.notEqual(top.model, 'openrouter/free', `${task} must not pick blind openrouter/free queue ahead of paid S/A models`);
    assert.equal(top.isFree, false, `${task} top candidate (${top.model}) should be a paid strong/fast coding model`);
  }
});

test('AIProviderHub in freeOnly mode does NOT promote paid models ahead of free models', async () => {
  const { hub } = await makeTempHub({ aiUsageLevel: 'free', autoTier: 'free', freeOnly: true });
  const picks = hub.candidates('PANEL_PLANNING', '', { includeFallbacks: true });
  assert.ok(picks.length >= 1);
  assert.equal(picks[0].isFree, true, 'freeOnly mode must stay strictly within free pool');
});

test('deterministicEvaluate rejects templateBaselineOnly results even if status is passed', () => {
  const verdict = deterministicEvaluate(
    { title: 'Customize cafe shop app', kind: 'create_app', spec: { kind: 'create_app' } },
    {
      status: 'passed',
      templateBaselineOnly: true,
      filesChanged: ['public/index.html', 'src/server.js'],
      checks: [{ name: 'smoke', pass: true }],
      summary: 'Starter template untouched',
    },
  );
  assert.equal(verdict.resolved, false);
  assert.equal(verdict.verificationStatus, 'FAIL');
  assert.match(verdict.reason, /Starter template untouched|TEMPLATE_BASELINE_ONLY|uncustomized starter template/i);
});

test('evaluateProductDepth flags untouched domain-commerce starter copy as ui_raw_template_leftovers / TEMPLATE_BASELINE_ONLY', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1570-tpl-'));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'cafe-board' }));
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:24\n');
  await fs.writeFile(path.join(dir, '.builder-template.json'), JSON.stringify({
    templateId: 'domain-commerce',
    originalTemplateUntouched: false,
    appCustomized: true,
  }));
  await fs.writeFile(path.join(dir, 'server.js'), `
    import fs from 'node:fs';
    const express = () => ({ get(){}, post(){}, listen(){} });
    const app = express();
    // writeFileSync('/tmp/x', '1');
    app.get('/health', (_, r) => r);
    app.get('/api/products', (_, r) => r);
    app.post('/api/orders', (_, r) => r);
    app.listen(8080);
  `);
  await fs.mkdir(path.join(dir, 'public'));
  await fs.writeFile(path.join(dir, 'public/index.html'), `
    <!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{margin:0}@media(max-width:600px){main{padding:8px}}</style></head>
    <body>
      <h1>Small Cafe Shop</h1>
      <p>Browse curated items, filter by category and checkout fast.</p>
      <h2>Featured collection</h2>
      <span>Carefully selected</span>
      <span>Simple ordering</span>
      <span>Self-hosted data</span>
      <p>Direct to your own server.</p>
      <p>No items match the current filter.</p>
      <form><label for="q">Search</label><input id="q"><button type="submit">Submit</button></form>
      <script>fetch('/api/products').then(()=>fetch('/api/orders',{method:'POST'}));</script>
    </body></html>
  `);

  const depth = await evaluateProductDepth(dir, {
    name: 'Small Cafe Shop',
    idea: 'Small Cafe Shop Order Board with espresso menu and order status',
  });
  assert.equal(depth.ok, false);
  assert.ok(depth.issues.includes('ui_raw_template_leftovers'));
  assert.equal(depth.tier, 'TEMPLATE_BASELINE_ONLY');
  assert.ok(depth.score <= 48, `Expected capped score <= 48, got ${depth.score}`);
});

test('computeProjectPreviewReadiness blocks untouched starter templates and flips ready only after real build + customization', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1570-prev-'));
  const slug = 'cafe-board-check';
  const projectDir = path.join(root, slug);
  const sourceDir = path.join(projectDir, 'source');
  const metaDir = path.join(projectDir, 'metadata');
  await fs.mkdir(path.join(sourceDir, 'public'), { recursive: true });
  await fs.mkdir(metaDir, { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'public/index.html'), '<h1>Starter</h1>');
  await fs.writeFile(path.join(sourceDir, 'package.json'), '{"name":"cafe-board"}');

  const projectsHelper = {
    sourceDir: () => sourceDir,
    projectDir: () => projectDir,
  };
  const project = { id: 'p1', slug, status: 'READY' };

  // 1. Untouched template must NOT be previewReady even if project status is READY
  await fs.writeFile(path.join(sourceDir, '.builder-template.json'), JSON.stringify({
    templateId: 'domain-commerce',
    originalTemplateUntouched: true,
    appCustomized: false,
  }));
  const r1 = computeProjectPreviewReadiness(project, { projects: projectsHelper });
  assert.equal(r1.previewReady, false);
  assert.equal(r1.previewStatus, 'uncustomized_template');
  assert.equal(r1.originalTemplateUntouched, true);

  // 2. While actively building uncustomized template -> status 'building', previewReady false
  const r2 = computeProjectPreviewReadiness({ ...project, status: 'BUILDING' }, { projects: projectsHelper });
  assert.equal(r2.previewReady, false);
  assert.equal(r2.previewStatus, 'building');

  // 3. Customized + static verified build -> previewReady true
  await fs.writeFile(path.join(sourceDir, '.builder-template.json'), JSON.stringify({
    templateId: 'domain-commerce',
    originalTemplateUntouched: false,
    appCustomized: true,
  }));
  await fs.writeFile(path.join(metaDir, 'test-plan.json'), JSON.stringify({ static: { status: 'passed' } }));
  const r3 = computeProjectPreviewReadiness(project, { projects: projectsHelper });
  assert.equal(r3.previewReady, true);
  assert.equal(r3.previewStatus, 'ready');
  assert.equal(r3.appCustomized, true);
  assert.equal(r3.buildVerified, true);
});

test('runNativeToolLoop preserves maxReadOnlyConsecutive: 0 and enforces write tools immediately on Iteration 1', async () => {
  const seenPrompts = [];
  const seenToolNames = [];
  const mockAi = {
    complete: async ({ prompt, tools }) => {
      seenPrompts.push(prompt);
      seenToolNames.push((tools || []).map((t) => t.name));
      return {
        provider: 'mock',
        model: 'mock-coder',
        toolCalls: [
          {
            name: 'write_file',
            args: { path: 'public/app.js', content: 'console.log("custom cafe board");', overwrite: true },
          },
          {
            name: 'finish',
            args: { summary: 'Customized on turn 1' },
          },
        ],
      };
    },
  };
  const executed = [];
  const res = await runNativeToolLoop({
    ai: mockAi,
    allowWrite: true,
    limits: { maxReadOnlyConsecutive: 0, maxIterations: 3 },
    prompt: 'PRELOADED FILES:\n- public/app.js',
    executeTools: async (actions) => {
      executed.push(...actions.map((a) => a.tool));
      return actions.map((a) => ({ tool: a.tool, ok: true, changed: true }));
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.aiCalls, 1);
  assert.equal(seenToolNames.length, 1);
  assert.ok(!seenToolNames[0].includes('read_file'), 'Iteration 1 must lock read_file when maxReadOnlyConsecutive is 0');
  assert.ok(seenToolNames[0].includes('write_file'));
  assert.ok(seenToolNames[0].includes('batch_write_files'));
  assert.match(seenPrompts[0], /MANDATORY WRITE TURN/);
  assert.deepEqual(executed, ['write_file']);
});

test('diversifyLadderByConnection deduplicates dated snapshot stems on one connection before falling back to duplicates', async () => {
  const { diversifyLadderByConnection, baseModelStem } = await import('../src/ai/hub/hub.js');
  assert.equal(baseModelStem('deepseek/deepseek-v4.1-flash-1214'), 'deepseek/deepseek-v4.1-flash');
  assert.equal(baseModelStem('deepseek/deepseek-v4.1-flash-1017'), 'deepseek/deepseek-v4.1-flash');
  assert.equal(baseModelStem('deepseek/deepseek-v4.1-flash'), 'deepseek/deepseek-v4.1-flash');

  const conn = { id: 'or-1', provider: 'openrouter' };
  const ladder = diversifyLadderByConnection([
    { conn, model: 'deepseek/deepseek-v4.1-flash' },
    { conn, model: 'deepseek/deepseek-v4.1-flash-1214' },
    { conn, model: 'deepseek/deepseek-v4.1-flash-1017' },
    { conn, model: 'deepseek/deepseek-v3.1-terminus' },
    { conn, model: 'qwen/qwen3.6-35b-a3b' },
    { conn, model: 'anthropic/claude-sonnet-5.6' },
  ], 4);
  assert.deepEqual(
    ladder.map((p) => p.model),
    [
      'deepseek/deepseek-v4.1-flash',
      'deepseek/deepseek-v3.1-terminus',
      'qwen/qwen3.6-35b-a3b',
      'anthropic/claude-sonnet-5.6',
    ],
  );
});

test('checkHtmlJsIdParity prints real missing DOM ID names instead of [object Object]', async () => {
  const { checkHtmlJsIdParity } = await import('../src/jobs/syntax-check.js');
  const res = checkHtmlJsIdParity([
    { path: 'public/index.html', content: '<html><body><div id="menu"></div></body></html>' },
    { path: 'public/app.js', content: 'document.getElementById("cartBtn"); document.getElementById("orderBoard"); document.getElementById("kpiTotal");' },
  ], { minMissingCount: 2, minMissingRatio: 0.5 });
  assert.equal(res.ok, false);
  assert.ok(!res.message.includes('[object Object]'), `Unexpected [object Object] in: ${res.message}`);
  assert.match(res.message, /cartBtn \(public\/app\.js\)/);
  assert.match(res.message, /orderBoard \(public\/app\.js\)/);
});
