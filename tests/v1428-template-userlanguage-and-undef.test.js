import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/db.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { findUndefinedIdentifiers } from '../src/jobs/undef-check.js';
import { runInitQualityLoop } from '../src/templates/init-loop.js';
import { registerPipeline } from '../src/jobs/pipeline.js';

async function withTmpDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1428-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeHealthyHtml(title, bodyText) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
:root{--bg:#0f172a;--fg:#f8fafc;--card:#1e293b}
body{margin:0;background:var(--bg);color:var(--fg);font-family:system-ui,sans-serif}
header{display:flex;justify-content:space-between;align-items:center;padding:16px}
main{display:grid;grid-template-columns:1fr 320px;gap:16px;padding:16px}
.card{background:var(--card);border-radius:12px;padding:16px}
@media (max-width:768px){main{grid-template-columns:1fr}}
</style></head><body><header><h1>${title}</h1><nav><button type="button" aria-label="Menu">☰</button></nav></header><main><section class="card"><form><label for="item">Món</label><input id="item" name="item"><button type="submit">Lưu</button></form><p>${bodyText}</p></section></main><script>fetch('/api/items');</script></body></html>`;
}

test('v1.42.8 AST check confirms pipeline.js and routes.js have zero undeclared identifiers', async () => {
  const pipelineCode = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  const routesCode = await fs.readFile(path.resolve('src/api/routes.js'), 'utf8');
  assert.deepEqual(findUndefinedIdentifiers(pipelineCode), []);
  assert.deepEqual(findUndefinedIdentifiers(routesCode), []);
});

test('v1.42.8 runInitQualityLoop recognizes DONE, PARTIAL, and actionLoop ok returns as customized', async () => {
  for (const caseSpec of [
    { label: 'DONE', ret: { outcome: 'DONE', files: ['public/index.html', 'public/app.js'] } },
    { label: 'PARTIAL', ret: { outcome: 'PARTIAL', files: [{ path: 'public/index.html' }] } },
    { label: 'ACTION_LOOP', ret: { ok: true, changedFiles: ['public/index.html', 'src/server.js'] } },
  ]) {
    await withTmpDir(async (dir) => {
      await fs.mkdir(path.join(dir, 'public'), { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0', dependencies: { express: '^4.19.0' }, scripts: { start: 'node server.js' } }));
      await fs.writeFile(
        path.join(dir, 'server.js'),
        "import express from 'express';\nconst app = express();\napp.get('/health', (_q, s) => s.json({ ok: true }));\napp.get('/api/items', (_q, s) => s.json([]));\napp.listen(8080, '0.0.0.0');\n",
      );
      await fs.writeFile(
        path.join(dir, 'public', 'index.html'),
        makeHealthyHtml('Quán Cà Phê Phố Cổ', 'Thực đơn Cà phê sữa đá Bạc xỉu Trà đào Giỏ hàng Đặt món Hóa đơn Thanh toán'),
      );
      await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\n');
      await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    image: x:1\n');
      await fs.writeFile(path.join(dir, 'config_options.yml'), 'options: []\n');
      await fs.writeFile(
        path.join(dir, '.builder-template.json'),
        JSON.stringify({ templateId: 'std-ecommerce-marketplace', originalTemplateUntouched: true }),
      );

      let callCount = 0;
      const res = await runInitQualityLoop({
        project: { id: `p-${caseSpec.label}`, slug: 'shop' },
        projects: { sourceDir: () => dir, get: (id) => ({ id, slug: 'shop' }) },
        idea: 'App quán cà phê và cửa hàng nhỏ',
        templateId: 'std-ecommerce-marketplace',
        hasAi: true,
        improveProject: async () => {
          callCount += 1;
          return caseSpec.ret;
        },
        testAndMaybeFix: async () => ({ status: 'passed' }),
      });

      assert.equal(res.ok, true, `${caseSpec.label}: expected ok: true, blockedReason=${res.blockedReason}`);
      assert.equal(res.customized, true, `${caseSpec.label}: expected customized: true`);
      assert.equal(callCount, 1, `${caseSpec.label}: should finish in 1 round instead of repeating 3 stalled attempts`);
      const meta = JSON.parse(await fs.readFile(path.join(dir, '.builder-template.json'), 'utf8'));
      assert.equal(meta.originalTemplateUntouched, false);
      assert.equal(meta.appCustomized, true);
    });
  }
});

test('v1.42.8 JobQueue.kick transitions returned { failed: true } results to failed without emitting Job finished.', async () => {
  await withTmpDir(async (tmp) => {
    const db = openDb(path.join(tmp, 'factory.db'));
    const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
    const jobs = new JobQueue({ db, log: noopLog });

    jobs.on('create_app', async () => ({
      projectId: 'proj-err-1',
      failed: true,
      code: 'TEMPLATE_CREATE_FAILED',
      error: 'Template creation failed cleanly.',
    }));

    const queued = jobs.enqueue({ type: 'create_app', payload: { idea: 'Demo failed state check' } });
    await jobs.kick(queued);
    const doneJob = jobs.get(queued.id);

    assert.equal(doneJob.status, 'failed');
    assert.equal(doneJob.stage, 'failed');
    assert.equal(doneJob.result?.failed, true);
    assert.equal(doneJob.result?.code, 'TEMPLATE_CREATE_FAILED');
    assert.equal(doneJob.events.some((e) => /Job finished\./i.test(e.message)), false, 'must never emit "Job finished." when failed: true');
    db.close?.();
  });
});

test('v1.42.8 pipeline create_app with preferTemplate runs through template fill, customize, and domainAcceptance without userLanguage ReferenceError', async () => {
  await withTmpDir(async (tmp) => {
    const db = openDb(path.join(tmp, 'factory.db'));
    const projectsRoot = path.join(tmp, 'projects');
    const templatesDir = path.resolve('templates');

    const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
    const cfg = {
      dataDir: tmp,
      projectsDir: projectsRoot,
      templatesDir,
      appName: 'App Builder',
      appUrl: 'http://127.0.0.1:3000',
      ai: { provider: 'openai', apiKey: 'sk-test-dummy' },
    };
    const projects = new ProjectManager({ cfg, db, log: noopLog });
    const snapshots = new SnapshotStore({ cfg, db, log: noopLog });
    const jobs = new JobQueue({ db, log: noopLog });

    const ai = {
      status: () => ({ configured: true, activeProvider: 'openai' }),
      hasActiveKey: () => true,
      getActiveConfig: () => ({ provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-test-dummy' }),
      completeJson: async ({ task }) => {
        if (task === 'IDEA_ANALYSIS') {
          return {
            json: {
              name: 'Shop Quan Ao',
              summary: 'Cửa hàng quần áo có giỏ hàng và đơn hàng',
              domain: 'fashion retail shop',
              primary_action: 'manage clothes and checkout orders',
              entities: ['products', 'orders'],
              questions: [],
            },
          };
        }
        if (task === 'PRODUCT_PLANNING') {
          return {
            json: {
              name: 'Shop Quan Ao',
              summary: 'Quản lý sản phẩm và đơn hàng',
              screens: [{ id: 'catalog', title: 'Sản phẩm' }],
              features: ['Sản phẩm', 'Giỏ hàng'],
              steps: ['Create catalog', 'Verify health'],
            },
          };
        }
        return { json: {} };
      },
      complete: async () => ({ text: 'No edits needed.' }),
      call: async () => ({ text: 'No edits needed.' }),
    };

    const runner = {
      verify: async () => ({ status: 'passed', checks: [] }),
      run: async () => ({ status: 'passed' }),
    };
    const runtime = {
      start: async () => ({ status: 'stopped', previewPath: '' }),
      stop: async () => {},
      get: () => null,
    };

    registerPipeline({
      cfg, db, log: noopLog, ai, projects, snapshots, jobs, runner, runtime,
      github: { status: () => ({ configured: false }) },
      recordActivity: async () => {},
    });

    const job = jobs.enqueue({
      type: 'create_app',
      payload: {
        idea: 'Tạo web shop bán quần áo thời trang',
        autoBuild: true,
        preferTemplate: true,
        templateId: 'std-ecommerce-marketplace',
        skipQuestions: true,
        uiLocale: 'vi',
      },
    });
    await jobs.kick(job);
    const finished = jobs.get(job.id);
    const eventsText = (finished.events || []).map((e) => e.message).join('\n');

    assert.ok(finished.events.some((e) => e.stage === 'template' && e.status === 'done'), `Expected template stage done; got: ${eventsText}`);
    assert.doesNotMatch(eventsText, /userLanguage is not defined/i, 'create_app must never fail with userLanguage is not defined');
    assert.notEqual(finished.result?.code, 'TEMPLATE_CREATE_FAILED');
    if (finished.status === 'failed') {
      assert.doesNotMatch(String(finished.error || ''), /userLanguage is not defined/i);
      assert.equal(finished.events.some((e) => /Job finished\./i.test(e.message)), false);
    }
    db.close?.();
  });
});
