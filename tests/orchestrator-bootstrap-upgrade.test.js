import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expandAllowedPaths } from '../src/panel/scope.js';
import { discoverCandidateApiRoutes, analyzeDeclaredApiRoutes } from '../src/testing/backend-qa.js';
import { getSelfTuningMode } from '../src/selftune/mode.js';
import { buildFastAgentDiagnosis } from '../src/jobs/verify-mode.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATES_DIR = path.join(ROOT_DIR, 'templates');

test('1. Bootstrap Template Ladder maps EN/VI F&B, POS, booking, and provides clean _core fallback', async (t) => {
  let mod;
  try {
    mod = await import('../src/templates/select-real.js');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && /acorn/.test(String(err?.message || ''))) {
      t.skip('Skipping select-real.js runtime import because node_modules (acorn) is not installed in sandbox');
      return;
    }
    throw err;
  }
  const { selectDomainPackForBlueprint, selectFallbackBootstrapTemplate } = mod;

  const fnb = await selectDomainPackForBlueprint(TEMPLATES_DIR, {}, { idea: 'Ứng dụng quán trà sữa và thực đơn topping' });
  assert.equal(fnb.templateId, 'domain-commerce');
  assert.equal(fnb.qaQualified, true);

  const booking = await selectDomainPackForBlueprint(TEMPLATES_DIR, {}, { idea: 'App đặt lịch hẹn salon spa' });
  assert.equal(booking.templateId, 'domain-clinic');
  assert.equal(booking.qaQualified, true);

  const arcade = await selectDomainPackForBlueprint(TEMPLATES_DIR, {}, { idea: 'Game bắn súng 2D arcade ngoài không gian' });
  assert.equal(arcade.templateId, 'domain-games-arcade');
  assert.equal(arcade.qaQualified, true);

  const fb = await selectFallbackBootstrapTemplate(TEMPLATES_DIR, {
    excludeIds: ['domain-commerce'],
    idea: 'App bán hàng POS tại quầy',
  });
  assert.equal(fb.fallbackToCore, true);
  assert.equal(fb.templateId, '_core');
});

test('2. expandAllowedPaths automatically adds real backend entrypoints on HTTP 404 / PREVIEW_FAILED while blocking forbidden paths', () => {
  const existing = new Set(['src/server.js', 'src/db.js', 'public/app.js', '.env', 'node_modules/x.js']);
  const res = expandAllowedPaths(
    { allowedPaths: ['public/app.js'] },
    {
      builderMode: 'DIAGNOSE_AND_FIX',
      errorTexts: ['Cannot POST /api/menu (HTTP 404) caused PREVIEW_FAILED; also check .env'],
      existsFn: (rel) => existing.has(rel),
      allowEvidenceExpand: true,
    },
  );
  assert.ok(res.allowedPaths.includes('public/app.js'));
  assert.ok(res.allowedPaths.includes('src/server.js'));
  assert.ok(res.allowedPaths.includes('src/db.js'));
  assert.equal(res.allowedPaths.includes('.env'), false);
  assert.equal(res.allowedPaths.includes('node_modules/x.js'), false);
});

test('3. discoverCandidateApiRoutes skips read-only GET /api/categories when POST routes exist', () => {
  const serverText = `
    app.get('/api/categories', (req, res) => res.json(['Coffee', 'Tea']));
    app.get('/api/products', (req, res) => res.json([]));
    app.post('/api/products', (req, res) => res.status(201).json({ id: 1 }));
    app.post('/api/orders', (req, res) => res.status(201).json({ id: 1 }));
  `;
  const declared = analyzeDeclaredApiRoutes(serverText, '');
  assert.equal(declared.get('/api/categories')?.methods.has('POST'), false);
  assert.equal(declared.get('/api/products')?.methods.has('POST'), true);

  const candidates = discoverCandidateApiRoutes(serverText, '', '/api/categories');
  assert.equal(candidates[0], '/api/products');
  assert.equal(candidates.includes('/api/categories'), false);
});

test('4. PanelPlanner.replan inherits failure errors/endpoints, sets DIAGNOSE_AND_FIX, and blocks re-init titles when files exist', async (t) => {
  let mod;
  try {
    mod = await import('../src/panel/planner.js');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && /acorn/.test(String(err?.message || ''))) {
      t.skip('Skipping planner.js runtime import because node_modules (acorn) is not installed in sandbox');
      return;
    }
    throw err;
  }
  const { PanelPlanner } = mod;
  const planner = new PanelPlanner({
    aiComplete: async () => ({
      json: {
        tasks: [{
          id: 't_fix_1',
          title: 'Initialize project structure and package.json',
          goal: 'Create package.json and initialize backend server',
          kind: 'code',
        }],
      },
    }),
  });

  const replanned = await planner.replan({
    mission: { planVersion: 1, projectFiles: ['package.json', 'src/server.js', 'public/app.js'] },
    failedTask: {
      id: 't1',
      title: 'Tạo API menu',
      spec: { goal: 'Add menu API', scope: { allowedPaths: ['public/app.js'] } },
      result: {
        summary: 'Cannot POST /api/menu returned HTTP 404',
        errors: [{ code: 'API_ROUNDTRIP_FAILED', message: 'Cannot POST /api/menu in src/server.js' }],
      },
    },
    evaluation: { decision: 'replan', hint: 'Add POST /api/menu handler in src/server.js' },
    language: 'Vietnamese',
    projectFiles: ['package.json', 'src/server.js', 'public/app.js'],
  });

  const codeTasks = replanned.tasks.filter((x) => (x.spec?.kind || x.kind) !== 'verify');
  assert.equal(codeTasks.length, 1);
  assert.equal(replanned.tasks.at(-1).spec?.kind || replanned.tasks.at(-1).kind, 'verify');
  const task = codeTasks[0];
  assert.equal(task.spec.builderMode, 'DIAGNOSE_AND_FIX');
  assert.doesNotMatch(task.title, /Initialize project structure|package\.json/i);
  assert.ok(task.spec.evidenceRefs.includes('src/server.js'));
  assert.ok(task.spec.evidenceRefs.some((r) => /\/api\/menu/.test(r)));
  assert.ok(task.spec.previousFailureEvidence);
});

test('5. Self-Tuning defaults to on (overridable) and buildFastAgentDiagnosis handles PREVIEW_FAILED/NO_CODE_CHANGE/ALLOWED_SCOPE_VIOLATION', async () => {
  assert.equal(getSelfTuningMode(undefined), 'on');
  assert.equal(getSelfTuningMode('shadow'), 'shadow');
  assert.equal(getSelfTuningMode('off'), 'off');

  const diag = await buildFastAgentDiagnosis({
    errors: [{ code: 'PREVIEW_FAILED', message: 'Cannot POST /api/menu (HTTP 404)' }],
    sourceDir: '/tmp/fake',
    attempt: 1,
    maxAttempts: 2,
    runAgentTools: async ({ actions }) => [{
      ok: true,
      startLine: 1,
      endLine: 10,
      content: `// ${actions[0].path}\napp.get('/api/health', ok);`,
    }],
  });
  assert.ok(diag);
  assert.equal(diag.decision, 'retry_with_hint');
  assert.equal(diag.source, 'fast_agent_skip_ai');
  assert.match(diag.hint, /src\/server\.js/);
});
