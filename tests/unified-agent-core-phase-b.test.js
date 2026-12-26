import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {
  executeAgentTools,
  runNativeAgentSession,
  READ_ONLY_TOOLS,
} from '../src/agent/execute-bridge.js';
import {
  UNIFIED_TOOL_CATALOG,
  getToolDescriptor,
} from '../src/agent/tool-catalog.js';
import {
  toolsFor,
  allowedToolNames,
} from '../src/agent/tool-schemas.js';
import { diagnoseProject } from '../src/diagnose/project.js';
import { diagnoseUpgradeRequest } from '../src/upgrade/engine.js';
import { registerPipeline } from '../src/jobs/pipeline.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/utils/logger.js';
import { openDb } from '../src/storage/db.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { registerRoutes } from '../src/api/routes.js';
import { createApp, listen } from '../src/http.js';

async function makeTempWorkspace(prefix = 'paf-phase-b-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('Catalog & schemas expose all Phase B core, intel, db, snapshot, and interactive browser tools with strict scope isolation', () => {
  const expectedTools = [
    'inspect_diff', 'delete_file', 'move_file', 'create_snapshot', 'restore_snapshot', 'install_dependency',
    'semantic_search', 'inspect_import_graph', 'preview_status', 'preview_logs', 'inspect_selected_element',
    'inspect_database', 'execute_readonly_query',
    'browser_check', 'browser_start', 'browser_navigate', 'browser_click', 'browser_fill',
    'browser_select', 'browser_submit', 'browser_scroll', 'browser_screenshot',
    'browser_console', 'browser_network', 'browser_console_network', 'browser_assert', 'browser_close',
  ];
  assert.ok(Array.isArray(UNIFIED_TOOL_CATALOG));
  for (const name of expectedTools) {
    const meta = getToolDescriptor(name);
    assert.ok(meta, `missing catalog entry for ${name}`);
    assert.ok(['SAFE', 'CONTROLLED', 'SENSITIVE'].includes(meta.permission), `bad permission on ${name}`);
  }

  // planOnly must strip all mutating & exec tools even if allowWrite/allowExec are passed true
  const planAllowed = allowedToolNames({ allowWrite: true, allowExec: true, includeIntel: true, allowDbProbe: true, allowBrowser: true, planOnly: true });
  for (const mut of ['write_file', 'search_replace', 'delete_file', 'move_file', 'install_dependency', 'restore_snapshot', 'run_command']) {
    assert.equal(planAllowed.has(mut), false, `planOnly must forbid ${mut}`);
  }
  assert.equal(planAllowed.has('semantic_search'), true);
  assert.equal(planAllowed.has('inspect_database'), true);
  assert.equal(planAllowed.has('execute_readonly_query'), true);
  assert.equal(planAllowed.has('browser_console_network'), true);
  assert.equal(READ_ONLY_TOOLS.has('inspect_diff'), true);

  // Full schema parity check
  const defs = toolsFor({ allowWrite: true, allowExec: true, includeIntel: true, allowWeb: true, allowBrowser: true, allowDbProbe: true });
  const defNames = new Set(defs.map((d) => d.name));
  for (const name of expectedTools) {
    assert.equal(defNames.has(name), true, `toolsFor missing ${name}`);
  }
});

test('Filesystem mutation & snapshot tools: move_file, delete_file, create_snapshot, inspect_diff, restore_snapshot', async () => {
  const dir = await makeTempWorkspace('paf-fs-tools-');
  try {
    await fs.writeFile(path.join(dir, 'app.js'), 'export const v = 1;\n', 'utf8');
    await fs.writeFile(path.join(dir, '.env'), 'SECRET=keepme\n', 'utf8');

    // Read-only mode must reject mutations
    const denied = await executeAgentTools({
      sourceDir: dir,
      allowWrite: false,
      actions: [{ tool: 'delete_file', path: 'app.js' }],
    });
    assert.equal(denied[0].ok, false);

    // Create checkpoint snapshot before editing
    const snapRes = await executeAgentTools({
      sourceDir: dir,
      allowWrite: true,
      actions: [{ tool: 'create_snapshot', label: 'before-refactor' }],
    });
    assert.equal(snapRes[0].ok, true);
    const snapId = snapRes[0].data?.snapshotId || snapRes[0].snapshotId;
    assert.ok(snapId);

    // Mutate with write_file + move_file + delete_file
    await fs.writeFile(path.join(dir, 'temp.txt'), 'remove me', 'utf8');
    const ops = await executeAgentTools({
      sourceDir: dir,
      allowWrite: true,
      actions: [
        { tool: 'move_file', from: 'app.js', to: 'src/app.js' },
        { tool: 'delete_file', path: 'temp.txt' },
      ],
    });
    assert.equal(ops[0].ok, true);
    assert.equal(ops[1].ok, true);

    // Protected .env cannot be deleted or moved
    const protDel = await executeAgentTools({
      sourceDir: dir,
      allowWrite: true,
      actions: [{ tool: 'delete_file', path: '.env' }],
    });
    assert.equal(protDel[0].ok, false);

    // inspect_diff against baseline manifest or snapshot
    const diffRes = await executeAgentTools({
      sourceDir: dir,
      allowWrite: false,
      actions: [{ tool: 'inspect_diff', snapshotId: snapId }],
    });
    assert.equal(diffRes[0].ok, true);
    const diffPayload = diffRes[0].data || diffRes[0];
    assert.ok(diffPayload.changedCount > 0 || diffPayload.added?.length || diffPayload.removed?.length);

    // restore_snapshot reverts app.js and removes src/app.js
    const restRes = await executeAgentTools({
      sourceDir: dir,
      allowWrite: true,
      actions: [{ tool: 'restore_snapshot', snapshotId: snapId }],
    });
    assert.equal(restRes[0].ok, true);
    const restoredContent = await fs.readFile(path.join(dir, 'app.js'), 'utf8');
    assert.match(restoredContent, /v = 1/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('install_dependency enforces package spec validation and permission gates', async () => {
  const dir = await makeTempWorkspace('paf-pkg-');
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }), 'utf8');
    const gated = await executeAgentTools({
      sourceDir: dir,
      allowWrite: true,
      allowExec: false,
      actions: [{ tool: 'install_dependency', packages: ['zod@^3.24.0'] }],
    });
    assert.equal(gated[0].ok, false);

    const badSpec = await executeAgentTools({
      sourceDir: dir,
      allowWrite: true,
      allowExec: true,
      actions: [{ tool: 'install_dependency', packages: ['express@latest'] }],
    });
    assert.equal(badSpec[0].ok, false);
    assert.match(badSpec[0].error, /wildcard|latest|invalid/i);

    const shellInj = await executeAgentTools({
      sourceDir: dir,
      allowWrite: true,
      allowExec: true,
      actions: [{ tool: 'install_dependency', packages: ['zod; rm -rf /'] }],
    });
    assert.equal(shellInj[0].ok, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Intel tools: semantic_search, inspect_import_graph, preview_status, preview_logs, inspect_selected_element', async () => {
  const dir = await makeTempWorkspace('paf-intel-');
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/server.js'), [
      "import { helper } from './helper.js';",
      "import { missingFn } from './does-not-exist.js';",
      'export function startOrderServer() { return helper(); }',
    ].join('\n'), 'utf8');
    await fs.writeFile(path.join(dir, 'src/helper.js'), 'export function helper() { return 42; }\n', 'utf8');
    await fs.writeFile(path.join(dir, 'public/index.html'), '<button id="checkoutBtn" class="btn primary">Place Tea Order</button>\n', 'utf8');

    const mockProjects = {
      async readMetadata(_proj, file, fb) {
        if (file === 'runtime.json') {
          return { status: 'failed', previewPath: '/preview/demo', error: 'TypeError: checkout failed', logs: 'STDOUT: listening on 3000\nSTDERR: TypeError at line 12' };
        }
        return fb;
      },
    };

    const res = await executeAgentTools({
      sourceDir: dir,
      project: { id: 'p-intel', slug: 'p-intel' },
      projects: mockProjects,
      selectedElement: { tag: 'button', id: 'checkoutBtn', selector: '#checkoutBtn', classes: 'btn primary', text: 'Place Tea Order' },
      actions: [
        { tool: 'semantic_search', query: 'startOrderServer checkout' },
        { tool: 'inspect_import_graph' },
        { tool: 'preview_status' },
        { tool: 'preview_logs' },
        { tool: 'inspect_selected_element' },
      ],
    });

    assert.equal(res[0].ok, true);
    const searchData = res[0].data || res[0];
    assert.ok((searchData.results || []).some((m) => m.path === 'src/server.js'));

    assert.equal(res[1].ok, true);
    const graphData = res[1].data || res[1];
    assert.ok((graphData.edges || []).some((e) => e.from === 'src/server.js' && e.to === 'src/helper.js'));
    assert.ok((graphData.brokenLocalImports || []).some((b) => b.from === 'src/server.js' && /does-not-exist/.test(b.specifier)));

    assert.equal(res[2].ok, true);
    const previewSt = res[2].data || res[2];
    assert.equal(previewSt.runtimeStatus, 'failed');
    assert.equal(previewSt.status, 'WARNING');

    assert.equal(res[3].ok, true);
    const previewLogs = res[3].data || res[3];
    assert.match(previewLogs.logs || '', /TypeError/);

    assert.equal(res[4].ok, true);
    const elData = res[4].data || res[4];
    assert.ok((elData.sourceMatches || []).some((m) => m.path === 'public/index.html'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SQLite DB tools inspect schema, run SELECT, mask sensitive columns, and block writes/multi-statements', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await makeTempWorkspace('paf-db-');
  try {
    await fs.mkdir(path.join(dir, 'data'), { recursive: true });
    const dbPath = path.join(dir, 'data/app.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT);
      INSERT INTO users (email, password) VALUES ('alice@example.com', 'super-secret-hash');
    `);
    db.close();

    const inspectRes = await executeAgentTools({
      sourceDir: dir,
      allowDbProbe: true,
      actions: [{ tool: 'inspect_database' }],
    });
    assert.equal(inspectRes[0].ok, true);
    const inspectData = inspectRes[0].data || inspectRes[0];
    assert.ok((inspectData.databases || []).some((d) => d.path === 'data/app.db'));

    const selectRes = await executeAgentTools({
      sourceDir: dir,
      allowDbProbe: true,
      actions: [{ tool: 'execute_readonly_query', path: 'data/app.db', sql: 'SELECT id, email, password FROM users' }],
    });
    assert.equal(selectRes[0].ok, true);
    const queryData = selectRes[0].data || selectRes[0];
    assert.equal(queryData.rows.length, 1);
    assert.equal(queryData.rows[0].email, 'alice@example.com');
    assert.equal(queryData.rows[0].password, '[REDACTED]');

    const writeBlocked = await executeAgentTools({
      sourceDir: dir,
      allowDbProbe: true,
      actions: [{ tool: 'execute_readonly_query', path: 'data/app.db', sql: "DELETE FROM users WHERE id = 1" }],
    });
    assert.equal(writeBlocked[0].ok, false);

    const multiBlocked = await executeAgentTools({
      sourceDir: dir,
      allowDbProbe: true,
      actions: [{ tool: 'execute_readonly_query', path: 'data/app.db', sql: 'SELECT 1; DROP TABLE users' }],
    });
    assert.equal(multiBlocked[0].ok, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Interactive Playwright browser tools obey SSRF loopback rules & runNativeAgentSession auto-closes sessions', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pong: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body><h1 id="title">Tea Shop</h1><input id="itemInput" /><button id="goBtn" onclick="document.getElementById(\'title\').textContent = document.getElementById(\'itemInput\').value">Go</button></body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const url = `http://127.0.0.1:${port}/`;

  const dir = await makeTempWorkspace('paf-browser-');
  let openedSid = null;
  try {
    // Blocked when allowBrowser is false
    const denied = await executeAgentTools({
      sourceDir: dir,
      allowBrowser: false,
      actions: [{ tool: 'browser_start', url }],
    });
    assert.equal(denied[0].ok, false);

    // SSRF remote domain blocked even when allowBrowser is true
    const ssrf = await executeAgentTools({
      sourceDir: dir,
      allowBrowser: true,
      actions: [{ tool: 'browser_start', url: 'https://example.com/' }],
    });
    assert.equal(ssrf[0].ok, false);

    // Simulate a native agent session that opens a browser session & returns finish without calling browser_close
    let call = 0;
    const mockAi = {
      async complete({ tools }) {
        call += 1;
        assert.ok(tools.some((t) => t.name === 'browser_console_network'));
        if (call === 1) {
          return {
            provider: 'openai',
            model: 'gpt-4o',
            toolCalls: [{ name: 'browser_start', args: { url } }],
          };
        }
        return {
          provider: 'openai',
          model: 'gpt-4o',
          toolCalls: [{ name: 'finish', args: { summary: 'Verified page loaded.' } }],
        };
      },
    };
    const session = await runNativeAgentSession({
      ai: mockAi,
      sourceDir: dir,
      prompt: 'Inspect the local preview',
      allowBrowser: true,
      strictTools: true,
    });
    assert.equal(session.ok, true);
    const startResult = session.transcript?.[0]?.results?.[0];
    assert.ok(startResult, 'expected browser_start result');
    if (startResult.ok && startResult.data?.sessionId) {
      openedSid = startResult.data.sessionId;
      // Calling browser_console_network after session ends should report session closed (cleaned up in finally!)
      const afterClose = await executeAgentTools({
        sourceDir: dir,
        allowBrowser: true,
        actions: [{ tool: 'browser_console_network', sessionId: openedSid }],
      });
      assert.equal(afterClose[0].ok, false);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await new Promise((r) => srv.close(r));
  }
});

test('diagnoseProject & diagnoseUpgradeRequest use native tool calling (planOnly, zero writes)', async () => {
  const dir = await makeTempWorkspace('paf-diag-');
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'tea-app', dependencies: { express: '^4.21.2' } }), 'utf8');
    await fs.writeFile(path.join(dir, 'server.js'), 'const express = require("express");\nconst app = express();\napp.get("/health", (_q, s) => s.json({ ok: true }));\n', 'utf8');

    const mockProjects = {
      sourceDir: () => dir,
      async readMetadata(_p, _f, fb) { return fb; },
      async saveMetadata() {},
    };
    const diagCalls = [];
    const mockAi = {
      async complete({ task, tools, requireTools, toolChoice }) {
        diagCalls.push({ task, requireTools, toolChoice, toolCount: tools?.length || 0, hasMutate: tools?.some((t) => t.name === 'write_file') });
        if (diagCalls.length === 1) {
          return {
            provider: 'openai',
            model: 'gpt-4o',
            toolCalls: [{ name: 'read_file', args: { path: 'server.js' } }],
          };
        }
        return {
          provider: 'openai',
          model: 'gpt-4o',
          toolCalls: [{
            name: 'finish',
            args: {
              summary: JSON.stringify({
                root_cause: 'Missing error handler',
                recommendation: 'Add express error middleware',
                risk: 'low',
                files: [],
                edits: [{ path: 'server.js', search: 'app.get("/health", (_q, s) => s.json({ ok: true }));', replace: 'app.get("/health", (_q, s) => s.json({ ok: true }));' }],
                expected_result: 'Errors handled cleanly',
                verification: ['node --check server.js'],
                needs_user_action: '',
              }),
            },
          }],
        };
      },
    };

    const diagOut = await diagnoseProject({
      project: { id: 'p1', slug: 'p1', name: 'Tea App', idea: 'Tea' },
      projects: mockProjects,
      ai: mockAi,
      logs: 'TypeError in server.js',
    });
    assert.ok(diagCalls.length >= 1);
    assert.equal(diagCalls[0].requireTools, true);
    assert.equal(diagCalls[0].hasMutate, false);
    assert.ok(diagOut.ai?.agent);
    assert.equal(diagOut.ai.agent.provider, 'openai');

    diagCalls.length = 0;
    const upgOut = await diagnoseUpgradeRequest({
      project: { id: 'p1', slug: 'p1', name: 'Tea App', idea: 'Tea' },
      projects: mockProjects,
      ai: mockAi,
      request: 'Add global error middleware',
      selectedElement: { tag: 'div', id: 'app', selector: '#app' },
    });
    assert.equal(diagCalls[0].requireTools, true);
    assert.equal(diagCalls[0].hasMutate, false);
    assert.equal(upgOut.recommendation, 'Add express error middleware');
    assert.equal(upgOut.agent.native, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('/api/chat and /api/projects/:id/chat forward planOnly & selectedElement cleanly', async () => {
  const tmp = await makeTempWorkspace('paf-routes-');
  const prevCwd = process.cwd();
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmp, 'data');
  cfg.projectsDir = path.join(tmp, 'projects');
  cfg.templatesDir = path.resolve(prevCwd, 'templates');
  cfg.port = 0;
  const log = createLogger('error');
  const db = openDb(cfg.dataDir);
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const app = createApp();
  const completeCalls = [];
  const ai = {
    complete: async ({ task, tools, requireTools }) => {
      completeCalls.push({ task, requireTools, hasWrite: tools?.some((t) => t.name === 'write_file') });
      return { provider: 'openai', model: 'gpt-4o', toolCalls: [{ name: 'finish', args: { summary: '1. Inspect UI\n2. Update button color' } }] };
    },
    completeJson: async () => ({ json: { route: 'build', resolved_idea: 'Tea shop' } }),
  };
  const ctx = {
    cfg, db, log, projects, snapshots, jobs,
    github: { configured: () => false },
    releases: { list: () => [] },
    runner: { status: () => ({ mode: 'native-preview' }) },
    ai,
  };
  registerPipeline(ctx);
  registerRoutes(app, ctx);
  const server = listen(app, { port: 0, bind: '127.0.0.1', publicDir: path.resolve(prevCwd, 'public'), log, cfg });

  try {
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const chatRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Create a milk tea POS app',
        planOnly: true,
        selectedElement: { tag: 'button', id: 'payBtn', selector: '#payBtn' },
      }),
    });
    assert.equal(chatRes.status, 202);
    const chatData = await chatRes.json();
    assert.equal(chatData.planOnly, true);
    assert.equal(chatData.route, 'plan');
    const enqueued = jobs.get(chatData.jobId);
    assert.equal(enqueued.payload.planOnly, true);
    assert.equal(enqueued.payload.autoBuild, false);
    assert.equal(enqueued.payload.selectedElement.selector, '#payBtn');

    // Also test project-scoped builder_chat with planOnly + selectedElement and wait for job handler completion
    const proj = await projects.create({ idea: 'Tea Shop', name: 'Tea Shop' });
    await fs.writeFile(path.join(projects.sourceDir(proj.slug), 'package.json'), JSON.stringify({ name: 'tea-shop' }), 'utf8');
    await fs.writeFile(path.join(projects.sourceDir(proj.slug), 'index.html'), '<button id="payBtn">Pay</button>', 'utf8');

    const projChatRes = await fetch(`${base}/api/projects/${proj.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Plan how to make the Pay button larger',
        planOnly: true,
        selectedElement: { tag: 'button', id: 'payBtn', selector: '#payBtn', text: 'Pay' },
      }),
    });
    assert.equal(projChatRes.status, 202);
    const projChatData = await projChatRes.json();
    assert.equal(projChatData.planOnly, true);
    const projJob = jobs.get(projChatData.jobId);
    assert.equal(projJob.payload.planOnly, true);
    assert.equal(projJob.payload.selectedElement.id, 'payBtn');

    // Wait briefly for the queued builder_chat planOnly job to complete and verify zero write tools were offered
    for (let i = 0; i < 40; i += 1) {
      const st = jobs.get(projChatData.jobId)?.status;
      if (st === 'done' || st === 'failed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const doneProjJob = jobs.get(projChatData.jobId);
    assert.equal(doneProjJob.status, 'done');
    assert.equal(doneProjJob.result.planOnly, true);
    assert.ok(completeCalls.some((c) => c.task === 'USER_CHAT' && c.requireTools === true && c.hasWrite === false));

    // Exercise 'ask' handler as well via /api/projects/:id/ask
    const askRes = await fetch(`${base}/api/projects/${proj.id}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Where is payBtn defined?' }),
    });
    assert.equal(askRes.status, 202);
    const askData = await askRes.json();
    for (let i = 0; i < 40; i += 1) {
      const st = jobs.get(askData.jobId)?.status;
      if (st === 'done' || st === 'failed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const doneAskJob = jobs.get(askData.jobId);
    assert.equal(doneAskJob.status, 'done');
    assert.equal(doneAskJob.result.agent.native, true);
    assert.ok(completeCalls.some((c) => c.task === 'AGENT_EXPLORER' && c.requireTools === true && c.hasWrite === false));
  } finally {
    await new Promise((r) => server.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
