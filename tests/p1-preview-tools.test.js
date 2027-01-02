import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/index.js';
import { openDb } from '../src/storage/db.js';
import { createLogger } from '../src/utils/logger.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { ProjectManager } from '../src/projects/manager.js';
import { BuildRunner } from '../src/docker/runner.js';
import { runNativeAgentSession, READ_ONLY_TOOLS } from '../src/agent/execute-bridge.js';
import { CONCURRENT_READ_TOOL_NAMES } from '../src/agent/tool-schemas.js';
import { detectHasWebUi, runAgentEdit, runAgentRepair } from '../src/agent/agent-create.js';
import { runIntelTool } from '../src/agent/tools/project-intel-tools.js';

function makeEnvCfg(tmpDir) {
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpDir, 'data');
  cfg.projectsDir = path.join(tmpDir, 'projects');
  cfg.port = 0;
  cfg.limits = { ...(cfg.limits || {}), sandboxTimeoutSec: 30 };
  const log = createLogger('error');
  const db = openDb(cfg.dataDir);
  const snapshots = new SnapshotStore({ cfg, db, log });
  const runner = new BuildRunner({ cfg, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots, previewRunner: runner });
  return { cfg, db, log, snapshots, runner, projects };
}

test('P1 CONCURRENT_READ_TOOL_NAMES and READ_ONLY_TOOLS exclude start_preview and preview_request', () => {
  assert.equal(CONCURRENT_READ_TOOL_NAMES.includes('start_preview'), false);
  assert.equal(CONCURRENT_READ_TOOL_NAMES.includes('preview_request'), false);
  assert.equal(READ_ONLY_TOOLS.has('start_preview'), false);
  assert.equal(READ_ONLY_TOOLS.has('preview_request'), false);
  assert.equal(READ_ONLY_TOOLS.has('preview_status'), true);
  assert.equal(READ_ONLY_TOOLS.has('preview_logs'), true);
});

test('P1 start_preview reuses healthy preview, auto-restarts on file edit, and preview_status/logs + preview_request work end-to-end', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1-preview-'));
  const { projects, runner, db } = makeEnvCfg(tmpDir);
  const project = await projects.create({ name: 'P1 Demo App', idea: 'Test P1 preview tools' });
  const srcDir = projects.sourceDir(project.slug);
  await fs.mkdir(srcDir, { recursive: true });
  await fs.writeFile(path.join(srcDir, 'package.json'), JSON.stringify({
    name: 'p1-demo-app',
    version: '1.0.0',
    type: 'module',
    scripts: { start: 'node server.js' },
  }, null, 2));
  await fs.writeFile(path.join(srcDir, 'server.js'), `
import http from 'node:http';
const port = Number(process.env.PORT || 3000);
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: 1 }));
    return;
  }
  if (req.url === '/login' && req.method === 'POST') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'sid=abc123; Path=/; HttpOnly',
    });
    res.end(JSON.stringify({ loggedIn: true }));
    return;
  }
  if (req.url === '/me') {
    const cookie = String(req.headers.cookie || '');
    res.writeHead(cookie.includes('sid=abc123') ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ authed: cookie.includes('sid=abc123') }));
    return;
  }
  if (req.url === '/upload' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: body.includes('hello-png'), ct: req.headers['content-type'] || '' }));
    });
    return;
  }
  if (req.url === '/hang') {
    return;
  }
  if (req.url === '/headers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ host: req.headers.host, xTest: req.headers['x-test'] || null }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('v1');
});
server.listen(port, '127.0.0.1', () => {
  console.log('P1_SERVER_READY_V1');
});
`, 'utf8');

  try {
    const cookieJar = new Map();
    const start1 = await runIntelTool({ tool: 'start_preview' }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(start1.ok, true, start1.error || 'start_preview 1 failed');
    assert.ok(start1.port > 0);
    assert.equal(start1.reused, false);

    // Live status & logs
    const st = await runIntelTool({ tool: 'preview_status', checkHttp: true }, { sourceDir: srcDir, project, projects });
    assert.equal(st.ok, true);
    assert.equal(st.running, true);
    assert.equal(st.port, start1.port);
    assert.equal(st.liveReachable?.ok, true);

    const logs = await runIntelTool({ tool: 'preview_logs' }, { sourceDir: srcDir, project, projects });
    assert.equal(logs.ok, true);
    assert.match(logs.logs, /P1_SERVER_READY_V1/);

    // Reuse when unchanged
    const start2 = await runIntelTool({ tool: 'start_preview' }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(start2.ok, true);
    assert.equal(start2.reused, true);
    assert.equal(start2.port, start1.port);

    // Session cookie jar persistence across calls
    const meBefore = await runIntelTool({ tool: 'preview_request', method: 'GET', path: '/me' }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(meBefore.httpStatus, 401);

    const loginRes = await runIntelTool({ tool: 'preview_request', method: 'POST', path: '/login', body: { user: 'demo' } }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.httpStatus, 200);
    assert.deepEqual(loginRes.sessionCookies, ['sid']);

    const meAfter = await runIntelTool({ tool: 'preview_request', method: 'GET', path: '/me' }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(meAfter.ok, true);
    assert.equal(meAfter.httpStatus, 200);

    // Multipart upload works end-to-end
    const uploadRes = await runIntelTool({
      tool: 'preview_request',
      method: 'POST',
      path: '/upload',
      multipart: {
        fieldName: 'image',
        fileName: 'sample"bad.png',
        contentType: 'image/png',
        contentBase64: Buffer.from('hello-png-bytes', 'utf8').toString('base64'),
        fields: { caption: 'test' },
      },
    }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(uploadRes.ok, true);
    assert.match(uploadRes.bodySnippet, /"received":true/);

    // Hanging handler yields structured NO_RESPONSE failure
    const hangRes = await runIntelTool({ tool: 'preview_request', method: 'GET', path: '/hang', timeoutMs: 1000 }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.code, 'NO_RESPONSE');

    // Boundary hardening: off-loopback blocked, Builder port blocked, port mismatch blocked, Host smuggling stripped
    const offLoop = await runIntelTool({ tool: 'preview_request', url: 'https://example.com/x', path: '/health' }, { sourceDir: srcDir, project, projects });
    assert.equal(offLoop.ok, false);
    assert.equal(offLoop.code, 'OFF_LOOPBACK_BLOCKED');

    const portMismatch = await runIntelTool({ tool: 'preview_request', port: start1.port + 1, path: '/health' }, { sourceDir: srcDir, project, projects });
    assert.equal(portMismatch.ok, false);
    assert.equal(portMismatch.code, 'PORT_MISMATCH');

    const prevBuilderPort = process.env.PORT;
    try {
      process.env.PORT = String(start1.port);
      const builderBlocked = await runIntelTool({ tool: 'preview_request', path: '/health' }, { sourceDir: srcDir, project, projects });
      assert.equal(builderBlocked.ok, false);
      assert.equal(builderBlocked.code, 'BUILDER_PORT_BLOCKED');
    } finally {
      if (prevBuilderPort === undefined) delete process.env.PORT;
      else process.env.PORT = prevBuilderPort;
    }

    const hdrRes = await runIntelTool({
      tool: 'preview_request',
      path: '/headers',
      headers: { Host: 'evil.com', 'X-Test': 'ok\r\nEvil: injected' },
    }, { sourceDir: srcDir, project, projects });
    assert.equal(hdrRes.ok, true);
    assert.match(hdrRes.bodySnippet, /127\.0\.0\.1/);
    assert.doesNotMatch(hdrRes.bodySnippet, /evil\.com/);

    // Edit source file -> mtime newer than startedAt -> start_preview automatically restarts with v2!
    await new Promise((r) => setTimeout(r, 80));
    const editedServer = (await fs.readFile(path.join(srcDir, 'server.js'), 'utf8'))
      .replace('version: 1', 'version: 2')
      .replace('P1_SERVER_READY_V1', 'P1_SERVER_READY_V2');
    await fs.writeFile(path.join(srcDir, 'server.js'), editedServer, 'utf8');

    const start3 = await runIntelTool({ tool: 'start_preview' }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(start3.ok, true, start3.error || 'start_preview restart failed');
    assert.equal(start3.reused, false);

    const health2 = await runIntelTool({ tool: 'preview_request', method: 'GET', path: '/health' }, { sourceDir: srcDir, project, projects, previewCookies: cookieJar });
    assert.equal(health2.ok, true);
    assert.match(health2.bodySnippet, /"version":2/);
  } finally {
    await runner.stopApp({ projectSlug: project.slug }).catch(() => {});
    try { db?.close?.(); } catch {}
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('P1 native loop runs same-turn [write_file, start_preview] sequentially and nudges once on unverified finish', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1-loop-'));
  const { projects, runner, db } = makeEnvCfg(tmpDir);
  const project = await projects.create({ name: 'P1 Loop App', idea: 'Verify ordering and finish gate' });
  const srcDir = projects.sourceDir(project.slug);
  await fs.mkdir(srcDir, { recursive: true });
  await fs.writeFile(path.join(srcDir, 'package.json'), JSON.stringify({
    name: 'p1-loop-app',
    version: '1.0.0',
    type: 'module',
    scripts: { start: 'node server.js' },
  }, null, 2));

  let step = 0;
  let sawVerifyNudge = false;
  const mockAi = {
    complete: async ({ prompt }) => {
      step += 1;
      if (step === 1) {
        return {
          provider: 'mock',
          model: 'mock-coder',
          usage: { total_tokens: 100 },
          toolCalls: [
            {
              name: 'write_file',
              args: {
                path: 'server.js',
                overwrite: true,
                content: `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, seq: 'after-write' }));
}).listen(port, '127.0.0.1');
`,
              },
            },
            { name: 'start_preview', args: {} },
            { name: 'finish', args: { summary: 'Done without verifying HTTP!' } },
          ],
        };
      }
      if (step === 2) {
        if (/IMPORTANT REMINDER:/.test(prompt) && /verify/i.test(prompt)) sawVerifyNudge = true;
        return {
          provider: 'mock',
          model: 'mock-coder',
          usage: { total_tokens: 90 },
          toolCalls: [
            { name: 'preview_request', args: { method: 'GET', path: '/health' } },
            { name: 'finish', args: { summary: 'Verified /health 200 OK.' } },
          ],
        };
      }
      return { provider: 'mock', model: 'mock-coder', usage: { total_tokens: 10 }, toolCalls: [{ name: 'finish', args: { summary: 'Done' } }] };
    },
  };

  try {
    const res = await runNativeAgentSession({
      ai: mockAi,
      sourceDir: srcDir,
      prompt: 'Create server.js and verify it.',
      projectId: project.id,
      project,
      projects,
      allowWrite: true,
      allowExec: true,
      includeIntel: true,
      profile: 'edit',
    });
    assert.equal(res.ok, true);
    assert.equal(sawVerifyNudge, true, 'expected one-time verify-before-finish nudge when finishing right after write without HTTP/syntax/test verification');
    assert.equal(step, 2);
    const firstTurn = res.transcript[0];
    assert.equal(firstTurn.results[0].tool, 'write_file');
    assert.equal(firstTurn.results[0].ok, true);
    assert.equal(firstTurn.results[1].tool, 'start_preview');
    assert.equal(firstTurn.results[1].ok, true, `start_preview should succeed AFTER write_file creates server.js: ${firstTurn.results[1]?.error}`);
    const secondTurn = res.transcript[1];
    const reqRes = secondTurn.results.find((r) => r.tool === 'preview_request');
    assert.equal(reqRes?.ok, true);
    assert.match(reqRes?.bodySnippet || '', /after-write/);
  } finally {
    await runner.stopApp({ projectSlug: project.slug }).catch(() => {});
    try { db?.close?.(); } catch {}
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('P1 tool exposure parity across Vietnamese, English, and Chinese prompts (no English keyword regex)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p1-locale-'));
  const { projects, db } = makeEnvCfg(tmpDir);
  const project = await projects.create({ name: 'Locale Parity App', idea: 'Trình quản lý ảnh' });
  const srcDir = projects.sourceDir(project.slug);
  await fs.mkdir(path.join(srcDir, 'public'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'public', 'index.html'), '<!doctype html><html><body><h1>Hi</h1></body></html>', 'utf8');

  assert.equal(await detectHasWebUi(srcDir), true);

  const recordedToolsByLocale = {};
  for (const [locale, feedback] of [
    ['vi', 'Sửa nút tải ảnh bị treo khi bấm lưu'],
    ['en', 'Fix the upload button hanging when clicking save'],
    ['zh', '修复点击保存时上传按钮卡死的问题'],
  ]) {
    let seenToolNames = [];
    const mockAi = {
      complete: async ({ tools }) => {
        seenToolNames = (tools || []).map((t) => t.name);
        return {
          provider: 'mock',
          model: 'mock-coder',
          usage: { total_tokens: 10 },
          toolCalls: [{ name: 'finish', args: { summary: 'Checked' } }],
        };
      },
    };
    await runAgentEdit({
      ai: mockAi,
      project,
      projects,
      sourceDir: srcDir,
      feedback,
      langOpts: { selectedLocale: locale },
      allowBrowser: true,
    });
    recordedToolsByLocale[locale] = seenToolNames;
  }

  assert.deepEqual(recordedToolsByLocale.vi, recordedToolsByLocale.en);
  assert.deepEqual(recordedToolsByLocale.zh, recordedToolsByLocale.en);
  assert.equal(recordedToolsByLocale.vi.includes('browser_check'), true);
  assert.equal(recordedToolsByLocale.vi.includes('start_preview'), true);
  assert.equal(recordedToolsByLocale.vi.includes('preview_request'), true);

  let repairToolNamesVi = [];
  let repairToolNamesEn = [];
  await runAgentRepair({
    ai: {
      complete: async ({ tools }) => {
        repairToolNamesVi = (tools || []).map((t) => t.name);
        return { provider: 'mock', model: 'mock', usage: { total_tokens: 5 }, toolCalls: [{ name: 'finish', args: { summary: 'done' } }] };
      },
    },
    project,
    projects,
    sourceDir: srcDir,
    errorText: 'Lỗi lưu dữ liệu khi bấm nút',
    allowBrowser: true,
  });
  await runAgentRepair({
    ai: {
      complete: async ({ tools }) => {
        repairToolNamesEn = (tools || []).map((t) => t.name);
        return { provider: 'mock', model: 'mock', usage: { total_tokens: 5 }, toolCalls: [{ name: 'finish', args: { summary: 'done' } }] };
      },
    },
    project,
    projects,
    sourceDir: srcDir,
    errorText: 'Button failed to save data',
    allowBrowser: true,
  });
  assert.deepEqual(repairToolNamesVi, repairToolNamesEn);
  assert.equal(repairToolNamesVi.includes('browser_check'), true);

  try { db?.close?.(); } catch {}
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
});
