import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { selectRealTemplate } from '../src/templates/select-real.js';
import { scanProject } from '../src/security/scanner.js';
import { findMissingNodeModules, ensureMissingDependencies } from '../src/projects/deps-fix.js';
import { runDare } from '../src/dare/engine.js';
import { detectRuntimeProfile } from '../src/runtime/runtime-orchestrator.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { runInitQualityLoop } from '../src/templates/init-loop.js';
import { AgentOrchestrator, createBugFixPlan } from '../src/agent/orchestrator.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATES = path.join(ROOT, 'templates');

async function makeTemp(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-part1-rec-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('selectRealTemplate returns null instead of forcing an unrelated template for custom ideas', async () => {
  const sel = await selectRealTemplate(TEMPLATES, 'A focus timer app with a Pomodoro countdown', { requireNetworkForThin: false });
  assert.equal(sel.templateId, null);
  assert.match(sel.reason, /custom AI build/i);
});

test('pipeline create_app allows safe AI fallback when no template matched and does not leave undeclared input', async () => {
  const code = await fs.readFile(path.join(ROOT, 'src/jobs/pipeline.js'), 'utf8');
  assert.match(code, /allowAiFallback/);
  assert.match(code, /RELEASE_SECURITY_BLOCKED/);
  assert.doesNotMatch(code, /\binput\b/);
});

test('build plans persist blocking findings and explain the security pause', async () => {
  const code = await fs.readFile(path.join(ROOT, 'src/jobs/pipeline.js'), 'utf8');
  assert.ok((code.match(/saveMetadata\(project, 'security\.json', result\.tested\.scan\)/g) || []).length >= 2);
  assert.match(code, /const verificationError = scanBlocked[\s\S]*result\.tested\.scan\.summary/);
  assert.equal((code.match(/Plan paused by the public-release security gate/g) || []).length, 2);
});

test('scanner allows .env.example and synthetic test tokens without blocking critical release', async () => {
  const dir = await makeTemp({
    'package.json': '{"name":"app","version":"1.0.0"}',
    '.env.example': 'PORT=8080\nADMIN_PASSWORD=\n',
    'tests/fixture.test.js': 'const fakeToken = "test_fake_token_example";\n',
  });
  const scan = await scanProject(dir);
  assert.equal(scan.critical, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('deps-fix detects undeclared third-party imports and populates package.json safely', async () => {
  const dir = await makeTemp({
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', type: 'module', dependencies: {} }),
    'server.js': "import express from 'express';\nconst app = express();\napp.listen(8080);\n",
  });
  const miss = await findMissingNodeModules(dir);
  assert.ok(miss.missing.includes('express'));
  const fixed = await ensureMissingDependencies(dir);
  assert.equal(fixed.changed, true);
  const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies.express);
  await fs.rm(dir, { recursive: true, force: true });
});

test('DARE dryRun avoids mutating files and records fingerprint history safely', async () => {
  const dir = await makeTemp({
    'package.json': JSON.stringify({ name: 'x', version: '1.0.0', type: 'module', scripts: { start: 'node server.js' } }),
    'server.js': "import http from 'node:http';\nhttp.createServer((_, r) => r.end('ok')).listen(3000, '127.0.0.1');\n",
  });
  const before = await fs.readFile(path.join(dir, 'server.js'), 'utf8');
  const d = await runDare({ sourceDir: dir, logs: 'listen 3000 127.0.0.1', dryRun: true, history: [] });
  const after = await fs.readFile(path.join(dir, 'server.js'), 'utf8');
  assert.equal(after, before);
  assert.ok(Array.isArray(d.history));
  await fs.rm(dir, { recursive: true, force: true });
});

test('runtime orchestrator profiles Static Web, Node Express, and Vite React consistently', async () => {
  const staticDir = await makeTemp({ 'index.html': '<!doctype html><html><body>Hi</body></html>' });
  const nodeDir = await makeTemp({ 'package.json': '{"name":"n","dependencies":{"express":"^4.19.0"},"scripts":{"start":"node server.js"}}', 'server.js': 'console.log(1)' });
  const viteDir = await makeTemp({ 'package.json': '{"name":"v","dependencies":{"react":"^19.0.0"},"devDependencies":{"vite":"^6.0.0"},"scripts":{"dev":"vite","build":"vite build"}}' });

  const s = await detectRuntimeProfile(staticDir);
  const n = await detectRuntimeProfile(nodeDir);
  const v = await detectRuntimeProfile(viteDir);
  assert.equal(s.runtime_id, 'static-web');
  assert.equal(n.runtime_id, 'nodejs');
  assert.equal(v.runtime_id, 'vite-frontend');

  await fs.rm(staticDir, { recursive: true, force: true });
  await fs.rm(nodeDir, { recursive: true, force: true });
  await fs.rm(viteDir, { recursive: true, force: true });
});

test('runInitQualityLoop stops early after 2 stalled rounds with no improvement', async () => {
  const dir = await makeTemp({
    'package.json': '{"name":"thin","version":"1.0.0"}',
    'Dockerfile': 'FROM node:22-alpine\n',
    'docker-compose.yml': 'services:\n  app:\n    image: x\n',
    'config_options.yml': 'options: []\n',
    'public/index.html': '<html><body><h1>Thin</h1></body></html>',
  });
  let improveCalls = 0;
  const projects = { sourceDir: () => dir, get: (p) => p };
  const res = await runInitQualityLoop({
    project: { id: 'p', slug: 'thin' },
    projects,
    idea: 'thin app',
    templateId: 'std-test',
    hasAi: true,
    improveProject: async () => { improveCalls += 1; },
    testAndMaybeFix: async () => ({ status: 'checked' }),
  });
  assert.equal(res.ok, false);
  assert.ok(improveCalls <= 3, `expected early stall stop, got ${improveCalls}`);
  assert.match(res.blockedReason || '', /Stopped early|quality/i);
  const depth = await evaluateProductDepth(dir, { name: 'Thin', idea: 'thin' });
  assert.equal(typeof depth.score, 'number');
  await fs.rm(dir, { recursive: true, force: true });
});

test('AgentOrchestrator creates and transitions step-by-step fix checklist cleanly', async () => {
  const orch = new AgentOrchestrator({});
  const plan = await createBugFixPlan({ feedback: 'Fix button not clicking in browser', language: 'English' });
  assert.ok(plan.steps.length >= 5);
  await orch.start(null, plan, 'reproduce_inspect', 'checking DOM');
  assert.equal(plan.runningStep, 'reproduce_inspect');
  await orch.complete(null, plan, 'reproduce_inspect', 'reproduced');
  await orch.finalize(null, plan, { outcome: 'DONE', verified: true });
  assert.equal(plan.status, 'done');
});
