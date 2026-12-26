import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { matchTemplates } from '../src/templates/library.js';
import { ProjectManager } from '../src/projects/manager.js';
import { normalizeGeneratedApp, recoverDraftFilesIfEmpty } from '../src/jobs/post-gen-normalizer.js';

const ROOT = process.cwd();
const TEMPLATES_DIR = path.join(ROOT, 'templates');

test('matchTemplates excludes gitea/infra apps and strips [APPROVED PLAN] block', async () => {
  const polluted = [
    'Tạo web đặt tour du lịch biển Đà Nẵng',
    '',
    '[APPROVED PLAN — execute cleanly and verify before finishing]',
    'Build a self-hosted git backend API SQLite repo wiki issues pull requests webhook server.',
  ].join('\n');

  const res = await matchTemplates(TEMPLATES_DIR, polluted);
  assert.doesNotMatch(res.query, /\[APPROVED PLAN/i);
  assert.notEqual(res.selected_template_id, 'gitea');
  assert.notEqual(res.selected_template_id, 'vaultwarden');
  assert.notEqual(res.selected_template_id, 'uptime-kuma');
  if (res.selected_template_id) {
    assert.ok(res.match_score >= 55, `Expected confident match score >= 55, got ${res.match_score}`);
  }
});

test('ProjectManager.chat caps oversized 685KB messages under 4200 chars', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-chat-cap-'));
  try {
    const pm = new ProjectManager({ cfg: { projectsDir: tmp } });
    const project = { id: 'p1', slug: 'cap-test' };
    await fs.mkdir(path.join(tmp, 'cap-test', 'metadata'), { recursive: true });
    const huge = 'SSH_KEY_DUMP '.repeat(55_000); // ~715 KB
    assert.ok(huge.length > 685_000);
    const rows = await pm.chat(project, huge, 'assistant');
    assert.equal(rows.length, 1);
    assert.ok(rows[0].message.length <= 4200, `Expected <= 4200 chars, got ${rows[0].message.length}`);
    assert.match(rows[0].message, /\[truncated \d+ chars\]/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('normalizeGeneratedApp pins wildcard deps, ensures index.html, injects UI-kit tokens, warns missing health', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-norm-'));
  try {
    await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'demo',
      dependencies: { express: '*', cors: 'latest', dotenv: '' },
    }, null, 2));
    await fs.writeFile(path.join(tmp, 'public', 'index.html'), '');
    await fs.writeFile(path.join(tmp, 'public', 'styles.css'), 'body { margin: 0; }\n');
    await fs.writeFile(path.join(tmp, 'server.js'), 'import express from "express";\nconst app = express();\napp.listen(3000);\n');

    const res = await normalizeGeneratedApp(tmp);
    assert.equal(res.ok, true);
    const pkg = JSON.parse(await fs.readFile(path.join(tmp, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies.express, '^4.21.2');
    assert.equal(pkg.dependencies.cors, '^2.8.5');
    assert.equal(pkg.dependencies.dotenv, '^16.4.7');

    const html = await fs.readFile(path.join(tmp, 'public', 'index.html'), 'utf8');
    assert.ok(html.length > 100);
    assert.match(html, /<!doctype html>/i);

    const css = await fs.readFile(path.join(tmp, 'public', 'styles.css'), 'utf8');
    assert.match(css, /:root\s*\{/);
    assert.match(css, /--primary\s*:/);

    assert.ok(res.warnings.includes('missing-health-route'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('recoverDraftFilesIfEmpty restores valid draft, skips gitea dumps, never overwrites non-empty source', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-draft-'));
  try {
    const sourceDir = path.join(tmp, 'source');
    const draftsDir = path.join(tmp, 'drafts');
    const goodDraft = path.join(draftsDir, 'good-draft');
    const poisonedDraft = path.join(draftsDir, 'poisoned-gitea');
    await fs.mkdir(path.join(goodDraft, 'public'), { recursive: true });
    await fs.mkdir(path.join(poisonedDraft, '.gitea'), { recursive: true });

    await fs.writeFile(path.join(goodDraft, 'server.js'), 'console.log("ok");\n');
    await fs.writeFile(path.join(goodDraft, 'public', 'index.html'), '<h1>Restored</h1>\n');
    await fs.writeFile(path.join(poisonedDraft, '.air.toml'), 'root = "."\n');
    await fs.writeFile(path.join(poisonedDraft, 'main.go'), 'package main\n');

    // Make poisoned draft newer so we prove it is skipped!
    const now = Date.now() / 1000;
    await fs.utimes(goodDraft, now - 60, now - 60);
    await fs.utimes(poisonedDraft, now, now);

    const r1 = await recoverDraftFilesIfEmpty(sourceDir, draftsDir);
    assert.equal(r1.recovered, true);
    assert.equal(r1.draftId, 'good-draft');
    assert.equal(r1.count, 2);
    const restoredHtml = await fs.readFile(path.join(sourceDir, 'public', 'index.html'), 'utf8');
    assert.match(restoredHtml, /Restored/);

    // Calling again on non-empty sourceDir must NOT overwrite
    const r2 = await recoverDraftFilesIfEmpty(sourceDir, draftsDir);
    assert.equal(r2.recovered, false);
    assert.equal(r2.reason, 'source_not_empty');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('public/app.js keeps approvedPlanText separate, routes continuation to /resume, supports splitter keyboard', async () => {
  const appJs = await fs.readFile(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = await fs.readFile(path.join(ROOT, 'public', 'styles.css'), 'utf8');

  // Plan text must be passed as its own form field, NOT concatenated into message
  assert.match(appJs, /form\.append\('approvedPlanText',\s*approvedPlanText\)/);
  assert.doesNotMatch(appJs, /payloadMessage\s*=\s*`\$\{planData\.fullMessage\}\\n\\n\[APPROVED PLAN/);

  // Natural Vietnamese continuation intent routes to /api/projects/:id/resume
  assert.match(appJs, /tiếp tục tạo app/);
  assert.match(appJs, /\/api\/projects\/\$\{state\.projectId\}\/resume/);

  // Preview state toggles body.has-live-preview and Publish button stays visible next to Versions
  assert.match(appJs, /classList\.toggle\('has-live-preview',\s*!!on\)/);
  assert.match(css, /body\.simple-mode\s+#btnPublish\s*\{\s*display:\s*inline-flex;/);
  assert.doesNotMatch(css, /#btnPublish\s*\{\s*display:\s*none;/);

  // AI Coordinator must NOT stuff instruction prompts into the user message field
  assert.doesNotMatch(appJs, /Hãy đóng vai AI Điều phối\.\s*KHÔNG sửa file/);
  assert.match(appJs, /isCoordinatorPlan:\s*true/);
  assert.match(appJs, /confirmNewApp:\s*true/);

  // Keyboard arrow support on workspace splitter
  assert.match(appJs, /e\.key\s*===\s*'ArrowLeft'/);
  assert.match(appJs, /e\.key\s*===\s*'ArrowRight'/);
});

test('stripCoordinatorInstruction extracts clean user request from legacy prompt wrappers', async () => {
  const { stripCoordinatorInstruction } = await import('../src/panel/service.js');
  const wrappedVi = `Hãy đóng vai AI Điều phối. KHÔNG sửa file hay viết code ngay.\nPhân tích yêu cầu sau:\n1. Bạn hiểu yêu cầu này là gì\n\nYêu cầu người dùng:\nTạo app quản lý tiệm bánh ngọt\n(Kèm 1 tệp đính kèm: menu.png)`;
  assert.equal(stripCoordinatorInstruction(wrappedVi), 'Tạo app quản lý tiệm bánh ngọt');

  const wrappedEn = `Act as the AI Coordinator. Do NOT modify files or write code yet.\nAnalyze:\n\nUser request:\nBuild a coffee shop POS`;
  assert.equal(stripCoordinatorInstruction(wrappedEn), 'Build a coffee shop POS');

  const plain = 'Thêm trang thống kê doanh thu theo tháng';
  assert.equal(stripCoordinatorInstruction(plain), plain);
});

test('preview handler serves static UI fallback for stopped Node/Express app and valid draft dir', async () => {
  const { createPreviewHandler, resolvePreviewUpstream } = await import('../src/preview.js');
  const http = await import('node:http');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-prev-'));
  try {
    // Default builder port guard must match port 3000 when PORT env unset
    const savedPort = process.env.PORT;
    delete process.env.PORT;
    try {
      assert.equal(resolvePreviewUpstream({ proxyHost: '127.0.0.1', proxyPort: 3000 }), null);
      assert.deepEqual(resolvePreviewUpstream({ proxyHost: '127.0.0.1', proxyPort: 45123 }), { host: '127.0.0.1', port: 45123 });
    } finally {
      if (savedPort !== undefined) process.env.PORT = savedPort;
    }

    // Stopped Express app with package.json + public/index.html
    const appDir = path.join(tmp, 'stopped-app');
    await fs.mkdir(path.join(appDir, 'source', 'public'), { recursive: true });
    await fs.writeFile(path.join(appDir, 'source', 'package.json'), JSON.stringify({ name: 'stopped-app' }));
    await fs.writeFile(path.join(appDir, 'source', 'public', 'index.html'), '<!doctype html><html><head><title>StoppedApp</title></head><body><h1>Hello Static</h1></body></html>');

    // Empty source/ with valid draft
    const draftAppDir = path.join(tmp, 'draft-app');
    await fs.mkdir(path.join(draftAppDir, 'source'), { recursive: true });
    await fs.mkdir(path.join(draftAppDir, 'metadata', 'drafts', 'd1', 'public'), { recursive: true });
    await fs.writeFile(path.join(draftAppDir, 'metadata', 'drafts', 'd1', 'public', 'index.html'), '<!doctype html><html><head><title>DraftApp</title></head><body><h1>Hello Draft</h1></body></html>');

    const map = {
      'stopped-app': { id: 'p1', slug: 'stopped-app', name: 'Stopped App', idea: 'Test app' },
      'draft-app': { id: 'p2', slug: 'draft-app', name: 'Draft App', idea: 'Tạo app phòng khám' },
    };
    const fakeProjects = {
      get: (k) => map[k] || null,
      list: () => Object.values(map),
      sourceDir: (slug) => path.join(tmp, slug, 'source'),
      projectDir: (p) => path.join(tmp, p.slug),
      readMetadata: async () => ({ status: 'stopped' }),
    };

    const handler = createPreviewHandler({ projects: fakeProjects });
    const srv = http.default.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      handler(req, res, u).catch((err) => { res.writeHead(500); res.end(String(err)); });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/preview/stopped-app/__app__/`);
      assert.equal(r1.status, 200);
      const t1 = await r1.text();
      assert.match(t1, /Hello Static/);
      assert.match(t1, /data-paf-static-banner/);
      assert.match(t1, /data-paf-bridge/);

      const r2 = await fetch(`http://127.0.0.1:${port}/preview/draft-app/__app__/`);
      assert.equal(r2.status, 200);
      const t2 = await r2.text();
      assert.match(t2, /Hello Draft/);
      assert.match(t2, /Xem trước bản nháp giao diện/);

      // HEAD request must succeed cleanly with empty body
      const rHead = await fetch(`http://127.0.0.1:${port}/preview/stopped-app/__app__/`, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
