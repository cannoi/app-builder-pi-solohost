import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/utils/logger.js';
import { openDb } from '../src/storage/db.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { BuildRunner } from '../src/docker/runner.js';
import { Sandbox } from '../src/sandbox/native.js';
import { registerPipeline } from '../src/jobs/pipeline.js';
import {
  blueprintMatchesRoute,
  inferDynamicFieldTypes,
  extractNumericRangeConstraints,
  adaptPayloadOn400,
} from '../src/testing/payload-infer.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import {
  createEvidenceCheck,
  createEvidenceEnvelope,
  evaluateEvidenceVerdict,
  fromPlaywrightResult,
} from '../src/qa/evidence.js';
import {
  canAttemptRepair,
  createTaskBudget,
  decideRollback,
} from '../src/qa/repair-controller.js';
import { classifyProviderFailure } from '../src/panel/provider-failure.js';
import { classifyFailure } from '../src/panel/failure-class.js';
import { createCostCollector, withCostTracking, snapshotCost } from '../src/qa/cost-tracker.js';
import { closeSharedBrowser } from '../src/qa/browser/engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUBBLETEA_DIR = path.resolve(__dirname, 'fixtures', 'bubbletea-express');

async function makeTempEnv(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-rc1-rc6-'));
  t.after(async () => {
    await closeSharedBrowser().catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });
  return tmp;
}

async function setupPipeline(t, aiFactory) {
  const tmp = await makeTempEnv(t);
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmp, 'data');
  cfg.projectsDir = path.join(tmp, 'projects');
  cfg.ai.geminiKey = 'test-key';
  const log = createLogger('error');
  const db = openDb(cfg.dataDir);
  t.after(() => db.close());
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const runner = new BuildRunner({ cfg, log });
  t.after(async () => {
    await runner.stopAllPreviews?.().catch(() => {});
  });
  const sandbox = new Sandbox({ runner });
  const ai = aiFactory();
  registerPipeline({ cfg, db, log, ai, projects, snapshots, jobs, github: { configured: () => false }, releases: {}, runner, sandbox });
  const project = await projects.create({ name: 'BubbleTea Express', idea: 'milk tea shop app' });
  const src = projects.sourceDir(project.slug);
  await fs.cp(BUBBLETEA_DIR, src, { recursive: true, force: true });
  return { projects, project, src, jobs, snapshots, runner };
}

test('RC1: stale blueprint is detected as mismatch and runtime/seeded fields win over blueprint', () => {
  const staleBlueprint = {
    entities: [
      {
        name: 'Task',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'priority', type: 'string' },
          { name: 'completed', type: 'boolean' },
        ],
      },
    ],
  };
  const seededReviews = [{ id: 1, author: 'Mina', rating: 5, comment: 'Great tea' }];
  const match = blueprintMatchesRoute(staleBlueprint, '/api/reviews', {
    serverText: 'if (m === "POST" && p === "/api/reviews") { const { author, rating, comment } = b; }',
    seededItems: seededReviews,
  });
  assert.equal(match.matched, false, 'stale Task blueprint must not match /api/reviews');
  assert.equal(match.blueprintStale, true, 'stale Task blueprint must set blueprintStale=true');

  const types = inferDynamicFieldTypes({
    seededItems: seededReviews,
    serverText: 'if (rating < 1 || rating > 5) return 400;',
    entity: { fields: [{ name: 'rating', type: 'string' }] },
  });
  assert.equal(types.get('rating'), 'number', 'seeded runtime number type must override blueprint string');

  const ranges = extractNumericRangeConstraints('if (!Number.isFinite(rating) || rating < 1 || rating > 5) return 400;');
  assert.deepEqual(ranges.get('rating'), { min: 1, max: 5 });

  const adapted = adaptPayloadOn400({ author: 'Test', rating: 99, comment: 'ok' }, '잘못된 평점입니다', types, {
    rangeConstraints: ranges,
    seededItems: seededReviews,
  });
  assert.ok(adapted && typeof adapted === 'object', 'expected adapted payload object');
  assert.ok(adapted.rating >= 1 && adapted.rating <= 5, `expected clamped rating in [1,5], got ${adapted.rating}`);
});

test('RC2: Korean/Vietnamese localized 400 validation error produces BLOCKED(QA_HARNESS), never APP FAIL', async (t) => {
  const tmp = await makeTempEnv(t);
  await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'loc-400', type: 'module', scripts: { start: 'node server.js' } }));
  await fs.writeFile(path.join(tmp, 'server.js'), `
    import http from 'node:http';
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"ok":true}'); }
      if (req.method === 'GET' && req.url === '/api/vouchers') { res.writeHead(200, {'content-type':'application/json'}); return res.end('[]'); }
      if (req.method === 'POST' && req.url === '/api/vouchers') {
        let raw = '';
        req.on('data', (c) => raw += c);
        req.on('end', () => {
          const b = JSON.parse(raw || '{}');
          if (!/^VIP-[A-Z0-9]{6}$/.test(String(b.secretPromoChecksum || ''))) {
            res.writeHead(400, {'content-type':'application/json; charset=utf-8'});
            return res.end(JSON.stringify({ error: 'Mã khuyến mãi và chữ ký kiểm tra không hợp lệ.' }));
          }
          res.writeHead(201, {'content-type':'application/json'});
          return res.end(JSON.stringify({ id: 1, ...b }));
        });
        return;
      }
      res.writeHead(404); res.end('not found');
    });
    srv.listen(Number(process.env.PORT || 0), '127.0.0.1');
  `);
  const res = await runBackendQa({ sourceDir: tmp });
  assert.equal(res.ok, true, `harness-blocked localized 400 must not mark app broken: ${JSON.stringify(res)}`);
  assert.equal(res.status, 'BLOCKED');
  assert.equal(res.origin, 'QA_HARNESS');
  assert.equal(classifyFailure({ errors: [{ code: 'QA_PAYLOAD_ADAPT_FAILED', message: 'blocked' }] }).kind, 'harness');
});

test('RC1+RC3: BubbleTea + "Add dark mode" with stale blueprint.json passes with 0 repair AI calls, 0 rollback, and BLUEPRINT_STALE non-blocking', async (t) => {
  const css = await fs.readFile(path.join(BUBBLETEA_DIR, 'public/styles.css'), 'utf8');
  const html = await fs.readFile(path.join(BUBBLETEA_DIR, 'public/index.html'), 'utf8');
  const js = await fs.readFile(path.join(BUBBLETEA_DIR, 'public/app.js'), 'utf8');
  let aiCallCount = 0;

  const { project, src, jobs } = await setupPipeline(t, () => ({
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async completeJson() {
      aiCallCount += 1;
      const darkVars = `\n:root[data-theme="dark"] { --primary:#d4a373; --primary-hover:#e6b88a; --accent:#b9855a; --bg-cream:#14100d; --card-bg:#1e1814; --text-main:#f3e9e0; --text-sub:#b8a99c; --border-color:#3a2f27; }\n:root[data-theme="dark"] button[type="submit"] { color:#14100d; }\n.theme-toggle { background:none; border:1px solid var(--border-color); color:var(--text-main); border-radius:999px; padding:6px 10px; cursor:pointer; }\n`;
      const toggleJs = `\n(function(){const r=document.documentElement;const s=localStorage.getItem('theme');if(s)r.setAttribute('data-theme',s);const b=document.getElementById('theme-toggle');if(b)b.addEventListener('click',()=>{const n=r.getAttribute('data-theme')==='dark'?'light':'dark';r.setAttribute('data-theme',n);localStorage.setItem('theme',n);});})();\n`;
      return {
        provider: 'mock',
        model: 'mock-model',
        json: {
          root_cause: 'Missing dark mode',
          risk: 'low',
          explanation: 'Added dark mode toggle and persistence',
          files: [
            { path: 'public/styles.css', content: css + darkVars },
            { path: 'public/index.html', content: html.replace(/(<header[^>]*>)/, '$1<button id="theme-toggle" class="theme-toggle" type="button" aria-label="Toggle dark mode">🌓</button>') },
            { path: 'public/app.js', content: js + toggleJs },
          ],
        },
      };
    },
    async complete() { return { provider: 'mock', model: 'mock-model', text: '{}' }; },
  }));

  // Plant a stale blueprint.json (unrelated Todo/Task entities)
  const staleBlueprint = { entities: [{ name: 'Todo', fields: [{ name: 'title', type: 'string' }, { name: 'done', type: 'boolean' }] }] };
  await fs.writeFile(path.join(src, 'blueprint.json'), JSON.stringify(staleBlueprint, null, 2));

  const collector = createCostCollector('rc1-stale-blueprint');
  const done = await withCostTracking(collector, async () => {
    const job = jobs.enqueue({
      type: 'mission_task',
      projectId: project.id,
      payload: {
        missionId: 'm-stale',
        taskId: 't-stale',
        projectId: project.id,
        builderMode: 'IMPLEMENT',
        spec: {
          kind: 'code',
          title: 'Add dark mode',
          goal: 'Add dark mode toggle with persisted preference',
          acceptance: ['Dark theme is available and togglable'],
        },
        attempt: 1,
        language: 'English',
      },
    });
    await jobs.kick(job);
    return jobs.get(job.id);
  });

  const cost = snapshotCost(collector);
  assert.equal(done.result.status, 'passed', JSON.stringify(done.result.errors));
  assert.equal(aiCallCount, 1, 'must make exactly 1 initial AI call and 0 repair AI calls');
  assert.ok(cost.chromiumLaunches <= 1, `expected <=1 chromium launch, got ${cost.chromiumLaunches}`);
  assert.ok(cost.serverSpawns <= 1, `expected <=1 server spawn, got ${cost.serverSpawns}`);
  assert.equal(cost.duplicateChecks, 0);
  const updatedCss = await fs.readFile(path.join(src, 'public/styles.css'), 'utf8');
  assert.match(updatedCss, /data-theme="dark"/, 'dark mode must be preserved (no rollback)');

  // Also verify runBackendQa flags BLUEPRINT_STALE info code instead of FAIL
  const bqa = await runBackendQa({ sourceDir: src, blueprint: staleBlueprint });
  assert.equal(bqa.ok, true, `runBackendQa must not fail on stale blueprint: ${JSON.stringify(bqa)}`);
  assert.ok(Array.isArray(bqa.infoCodes) && bqa.infoCodes.includes('BLUEPRINT_STALE'), `expected BLUEPRINT_STALE in infoCodes, got ${JSON.stringify(bqa.infoCodes)}`);
});

test('RC4: PRE_EXISTING failures are ignored by repair gate and overall verdict', () => {
  const preCheck = createEvidenceCheck({
    id: 'static:readme',
    criterionId: 'static',
    layer: 'static',
    verdict: 'FAIL',
    severity: 'MINOR',
    origin: 'APP',
    relation: 'PRE_EXISTING',
    detail: 'README.md missing before task',
    critical: false,
  });
  const inScopePass = createEvidenceCheck({
    id: 'visual:dark_mode_contract',
    criterionId: 'theme_visual_change',
    layer: 'visual',
    verdict: 'PASS',
    severity: 'INFO',
    origin: 'APP',
    relation: 'IN_SCOPE',
    detail: 'Dark mode passed',
    critical: true,
  });
  const env = createEvidenceEnvelope({ phase: 'post_change', checks: [preCheck, inScopePass] });
  const verdictRes = evaluateEvidenceVerdict(env);
  assert.equal(verdictRes.verdict, 'PASS');
  assert.ok(verdictRes.reasonCodes.includes('PRE_EXISTING_ISSUE'));
  const gate = canAttemptRepair({ qaEvidence: env, hasAiConfigured: true });
  assert.equal(gate.allowAi, false);
  assert.equal(gate.reasonCode, 'PRE_EXISTING_ONLY');
});

test('RC5: NO_CODE_CHANGE hard-stops after at most 1 retry without rolling back valid prior files', async (t) => {
  let calls = 0;
  const { project, src, jobs } = await setupPipeline(t, () => ({
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async completeJson() {
      calls += 1;
      return {
        provider: 'mock',
        model: 'mock-model',
        json: { root_cause: 'Nothing to change', risk: 'low', explanation: 'No edits', files: [] },
      };
    },
    async complete() { return { provider: 'mock', model: 'mock-model', text: '{}' }; },
  }));

  const sentinel = '/* keep-me-intact */\n';
  await fs.writeFile(path.join(src, 'public/styles.css'), sentinel + await fs.readFile(path.join(src, 'public/styles.css'), 'utf8'));

  const job = jobs.enqueue({
    type: 'mission_task',
    projectId: project.id,
    payload: {
      missionId: 'm-noop',
      taskId: 't-noop',
      projectId: project.id,
      builderMode: 'IMPLEMENT',
      spec: { kind: 'code', title: 'Update header', goal: 'Fix header spacing and adjust padding' },
      attempt: 1,
      language: 'English',
    },
  });
  await jobs.kick(job);
  const done = jobs.get(job.id);
  assert.equal(done.result.status, 'failed');
  assert.ok(calls <= 2, `NO_CODE_CHANGE must hard-stop after <=1 retry (<=2 calls), got ${calls}`);
  const afterCss = await fs.readFile(path.join(src, 'public/styles.css'), 'utf8');
  assert.ok(afterCss.startsWith(sentinel), 'prior valid file content must remain intact');

  // Conditional rollback preserves best partial progress over baseline
  const rb = decideRollback({
    baselineScore: 1,
    currentScore: 1,
    bestCheckpoint: { snapshotId: 'snap-good', score: 3, files: ['public/styles.css'] },
    initialCheckpoint: { id: 'snap-init' },
    regressed: false,
  });
  assert.equal(rb.preservePartial, true);
  assert.equal(rb.rollbackTargetId, 'snap-good');
});

test('RC6: missing Chromium produces NOT_TESTED (not PASS) and provider outage returns provider_paused preserving budget & files', async (t) => {
  const missingChecks = fromPlaywrightResult({
    status: 'skipped',
    reason: 'Chromium binary missing',
    evidence: { browserAvailable: false },
  });
  assert.ok(missingChecks.some((c) => c.verdict === 'NOT_TESTED' && c.origin === 'ENVIRONMENT'));
  assert.ok(!missingChecks.some((c) => c.id.includes('boot') && c.verdict === 'PASS'));

  const budget = createTaskBudget({ maxLoops: 2, maxAiCalls: 4 });
  budget.consumeAi(1);
  const providerGate = canAttemptRepair({
    err: Object.assign(new Error('The provider is temporarily unavailable.'), { code: 'AI_UNAVAILABLE' }),
    budget,
  });
  assert.equal(providerGate.allowAi, false);
  assert.equal(providerGate.providerPaused, true);
  assert.equal(providerGate.refundTurn, true);

  const { project, src, jobs } = await setupPipeline(t, () => ({
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async completeJson() {
      const e = new Error('The provider is temporarily unavailable.');
      e.code = 'AI_UNAVAILABLE';
      throw e;
    },
    async complete() { throw Object.assign(new Error('quota'), { code: 'AI_QUOTA' }); },
  }));

  const priorHtml = await fs.readFile(path.join(src, 'public/index.html'), 'utf8');
  const job = jobs.enqueue({
    type: 'mission_task',
    projectId: project.id,
    payload: {
      missionId: 'm-prov',
      taskId: 't-prov',
      projectId: project.id,
      builderMode: 'IMPLEMENT',
      spec: { kind: 'code', title: 'Add dark mode', goal: 'Add dark mode toggle' },
      attempt: 1,
      language: 'English',
    },
  });
  await jobs.kick(job);
  const res = jobs.get(job.id).result;
  assert.equal(res.providerBlocked, true);
  assert.equal(res.providerInfra, true);
  assert.equal(res.recommendedNextAction, 'wait_provider');
  assert.equal(classifyFailure(res).kind, 'provider');
  assert.equal(classifyProviderFailure(res)?.code, 'AI_UNAVAILABLE');
  assert.equal(await fs.readFile(path.join(src, 'public/index.html'), 'utf8'), priorHtml);
});
