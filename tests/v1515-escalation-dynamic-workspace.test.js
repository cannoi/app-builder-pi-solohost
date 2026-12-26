import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { selectEscalationTier } from '../src/panel/engine-router.js';
import { modelTier } from '../src/ai/hub/model-strength.js';
import { runAgentEdit, runAgentRepair } from '../src/agent/agent-create.js';
import { runNativeAgentSession } from '../src/agent/execute-bridge.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { runAgentTools } from '../src/ai/agent-tools.js';
import { runSandboxTool } from '../src/agent/tools/sandbox-tools.js';
import { validateWorkspaceWriteAccess, isOutsideWorkspacePath, isForbiddenWorkspacePath } from '../src/panel/scope.js';
import { AIGateway } from '../src/ai/gateway.js';

function createStubJobs({ handler }) {
  const store = new Map();
  let busy = false;
  return {
    setBusy(v) { busy = v; },
    isBusy: () => busy,
    enqueue: ({ type, projectId, payload }) => {
      const id = `j_${store.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [], result: null, error: null };
      store.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = store.get(job.id);
      rec.status = 'running';
      try {
        const result = await handler(rec, rec.payload);
        if (rec.status !== 'cancelled') {
          rec.status = 'done';
          rec.result = result;
        }
      } catch (err) {
        rec.status = 'failed';
        rec.error = err.message;
      }
    },
    get: (id) => store.get(id) || null,
    list: () => [...store.values()],
    requestCancel: () => {},
  };
}

describe('v1.51.5 Model Escalation & Dynamic Workspace Permissions (14 mocked cases)', () => {
  it('1. Weak model (Tier C) escalates to L2 with preferStrongModel, allowModelEscalation, lockModel=false, expandWorkspace=true', () => {
    const tier = modelTier('gemini-3.1-flash-lite-preview');
    assert.equal(tier, 'C');
    const plan = selectEscalationTier({ engineMode: 'hybrid', attempt: 2, modelTier: tier, microFixCount: 0, maxMicroFixPerTask: 2 });
    assert.equal(plan.tier, 'L2');
    assert.equal(plan.preferStrongModel, true);
    assert.equal(plan.allowModelEscalation, true);
    assert.equal(plan.lockModel, false);
    assert.equal(plan.expandWorkspace, true);
  });

  it('2. PanelDispatcher micro_fix infers Tier C from modelsUsed/fast tier and forwards lockModel & escalationReason in job payload', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-esc-disp-'));
    const db = openDb(dir);
    t.after(async () => {
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    });
    const srcDir = path.join(dir, 'p1');
    await fs.mkdir(srcDir, { recursive: true });
    const projects = {
      list: () => [{ id: 'p1', slug: 'p1', name: 'App', status: 'ready' }],
      get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'App', status: 'ready' } : null),
      sourceDir: (slug) => path.join(dir, slug),
      readMetadata: async () => null,
      saveMetadata: async () => {},
    };
    const payloads = [];
    const jobs = createStubJobs({
      handler: async (_rec, payload) => {
        payloads.push(payload);
        if (payloads.length <= 2) {
          return { status: 'failed', filesChanged: ['public/app.js'], checks: [], errors: [{ code: 'TEST_FAILED', message: `API 404 (${payloads.length})` }] };
        }
        return { status: 'passed', filesChanged: ['src/server.js'], checks: [{ name: 'static', pass: true }], errors: [] };
      },
    });
    const svc = new PanelService({
      db,
      projects,
      jobs,
      ai: {
        status: () => ({ configured: true }),
        async complete({ task }) {
          if (task === 'PANEL_EVAL') {
            return { json: { decision: 'micro_fix', hint: 'Sửa endpoint API /api/items', reason: 'API 404' } };
          }
          return { text: 'ok' };
        },
      },
      cfg: { dataDir: dir },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    svc.dispatcher.pollIntervalMs = 10;
    const m = await svc.createMission({
      projectKey: 'p1',
      goal: 'Sửa UI',
      tasks: [{ id: 't1', title: 'Cập nhật UI', kind: 'code', writes: ['public/app.js'], preferredTier: 'fast' }],
    });
    await svc.dispatcher.approve(m.id, { expectedProjectKey: 'p1', autoRun: true, approvedByUser: true, planHash: m.planHash });
    for (let i = 0; i < 40; i += 1) {
      const cur = svc.store.getMission(m.id);
      if (['done', 'failed', 'paused'].includes(cur.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const microPayload = payloads.find((p) => p.taskId?.startsWith('fix-'));
    assert.ok(microPayload, 'Expected escalated micro_fix payload (fix-1)');
    assert.equal(microPayload.builderMode, 'DIAGNOSE_AND_FIX');
    assert.equal(microPayload.preferStrongModel, true);
    assert.equal(microPayload.allowModelEscalation, true);
    assert.equal(microPayload.lockModel, false);
    assert.equal(microPayload.expandWorkspace, true);
    assert.ok(microPayload.escalationReason, 'Expected escalationReason on micro_fix payload');
  });

  it('3. Explicit user model lock prevents micro_fix from overriding lockModel or auto-escalating', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-lock-disp-'));
    const db = openDb(dir);
    t.after(async () => {
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    });
    const projects = {
      list: () => [{ id: 'p1', slug: 'p1', name: 'App', status: 'ready' }],
      get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'App', status: 'ready' } : null),
      sourceDir: (slug) => path.join(dir, slug),
      readMetadata: async () => null,
      saveMetadata: async () => {},
    };
    const payloads = [];
    const jobs = createStubJobs({
      handler: async (_rec, payload) => {
        payloads.push(payload);
        if (payloads.length <= 2) {
          return { status: 'failed', filesChanged: ['public/app.js'], checks: [], errors: [{ code: 'TEST_FAILED', message: `fail ${payloads.length}` }] };
        }
        return { status: 'passed', filesChanged: ['public/app.js'], checks: [{ name: 'static', pass: true }], errors: [] };
      },
    });
    const svc = new PanelService({
      db,
      projects,
      jobs,
      ai: {
        status: () => ({ configured: true }),
        async complete({ task }) {
          if (task === 'PANEL_EVAL') {
            return { json: { decision: 'micro_fix', hint: 'Fix app.js', reason: 'fail' } };
          }
          return { text: 'ok' };
        },
      },
      cfg: { dataDir: dir },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    svc.dispatcher.pollIntervalMs = 10;
    const m = await svc.createMission({
      projectKey: 'p1',
      goal: 'Sửa UI',
      panelModel: { locked: true, model: 'gemini-3.1-flash-lite-preview' },
      tasks: [{ id: 't1', title: 'Cập nhật UI', kind: 'code', writes: ['public/app.js'] }],
    });
    svc.store.updateMission(m.id, { panelModel: { locked: true, ref: 'gemini:gemini-3.1-flash-lite-preview' } });
    await svc.dispatcher.approve(m.id, { expectedProjectKey: 'p1', autoRun: true, approvedByUser: true, planHash: m.planHash });
    for (let i = 0; i < 40; i += 1) {
      const cur = svc.store.getMission(m.id);
      if (['done', 'failed', 'paused'].includes(cur.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const microPayload = payloads.find((p) => p.taskId?.startsWith('fix-'));
    assert.ok(microPayload, 'Expected micro_fix payload (fix-1)');
    assert.equal(microPayload.builderMode, 'DIAGNOSE_AND_FIX');
    assert.equal(microPayload.lockModel, true);
    assert.equal(microPayload.allowModelEscalation, false);
  });

  it('4. runAgentEdit & runNativeAgentSession propagate preferStrongModel, allowModelEscalation, lockModel to ai.complete', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-agent-prop-'));
    try {
      await fs.writeFile(path.join(dir, 'index.js'), 'console.log(1);\n', 'utf8');
      const seen = [];
      const mockAi = {
        async complete(req) {
          seen.push({
            preferredTier: req.preferredTier,
            preferStrongModel: req.preferStrongModel,
            allowModelEscalation: req.allowModelEscalation,
            lockModel: req.lockModel,
          });
          return {
            text: '',
            toolCalls: [{ id: 'f1', name: 'finish', args: { summary: 'done' } }],
            provider: 'mock',
            model: 'mock-pro',
          };
        },
      };
      await runAgentEdit({
        ai: mockAi,
        project: { id: 'p1', slug: 'p1' },
        sourceDir: dir,
        feedback: 'Fix error',
        preferredTier: 'auto',
        preferStrongModel: true,
        allowModelEscalation: true,
        lockModel: false,
        expandWorkspace: true,
        limits: { maxIterations: 2, maxToolCalls: 4 },
      });
      await runAgentRepair({
        ai: mockAi,
        project: { id: 'p1', slug: 'p1' },
        sourceDir: dir,
        feedback: 'Repair error',
        preferredTier: 'strong',
        preferStrongModel: true,
        allowModelEscalation: true,
        lockModel: false,
        expandWorkspace: true,
        limits: { maxIterations: 2, maxToolCalls: 4 },
      });
      await runNativeAgentSession({
        ai: mockAi,
        sourceDir: dir,
        prompt: 'Direct session',
        preferStrongModel: true,
        allowModelEscalation: true,
        lockModel: false,
        expandWorkspace: true,
        limits: { maxIterations: 2, maxToolCalls: 4 },
      });
      assert.equal(seen.length, 3);
      for (const req of seen) {
        assert.equal(req.preferredTier, 'strong');
        assert.equal(req.preferStrongModel, true);
        assert.equal(req.allowModelEscalation, true);
        assert.equal(req.lockModel, false);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('5. runNativeToolLoop rotates avoidModels on repeated_tool_batch only when lockModel !== true', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-loop-rot-'));
    try {
      await fs.writeFile(path.join(dir, 'a.js'), 'export const x = 1;\n', 'utf8');
      const seenAvoid = [];
      let call = 0;
      const aiUnlocked = {
        hub: { state: () => ({ lockPreferredModel: false }) },
        async complete(req) {
          seenAvoid.push([...(req.avoidModels || [])]);
          call += 1;
          if (call <= 2) {
            return { text: '', toolCalls: [{ id: `r_${call}`, name: 'read_file', args: { path: 'a.js' } }], provider: 'gemini', model: 'weak-m' };
          }
          return { text: '', toolCalls: [{ id: 'fin', name: 'finish', args: { summary: 'ok' } }], provider: 'gemini', model: 'strong-m' };
        },
      };
      const res = await runNativeToolLoop({
        ai: aiUnlocked,
        executeTools: async () => [{ ok: true, content: 'export const x = 1;\n' }],
        prompt: 'read once',
        lockModel: false,
        allowModelEscalation: true,
        limits: { maxIterations: 4, maxToolCalls: 6 },
      });
      assert.equal(res.stopReason, 'finish');
      assert.ok(seenAvoid[2].includes('weak-m'), `Expected weak-m rotated into avoidModels, got ${JSON.stringify(seenAvoid)}`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('6. AIGateway.complete forwards preferStrongModel, allowModelEscalation, lockModel to hub.execute', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-gw-prop-'));
    try {
      const captured = [];
      const mem = new Map();
      const gw = new AIGateway({
        db: { setting: (k, def) => (mem.has(k) ? mem.get(k) : def), setSetting: (k, v) => mem.set(k, v) },
        cfg: { dataDir: dir, ai: {} },
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
      gw.hub = {
        async execute(opts) {
          captured.push(opts);
          return { provider: 'mock', model: 'mock-strong', durationMs: 5, tokens: 10, text: 'ok' };
        },
      };
      await gw.complete({
        task: 'AGENT_EDIT',
        prompt: 'hi',
        preferStrongModel: true,
        allowModelEscalation: true,
        lockModel: false,
      });
      assert.equal(captured.length, 1);
      assert.equal(captured[0].preferStrongModel, true);
      assert.equal(captured[0].allowModelEscalation, true);
      assert.equal(captured[0].lockModel, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('7. micro_fix escalation stops cleanly at L3 once maxMicroFixPerTask is reached', () => {
    const plan = selectEscalationTier({ engineMode: 'hybrid', attempt: 4, modelTier: 'C', microFixCount: 2, maxMicroFixPerTask: 2 });
    assert.equal(plan.tier, 'L3');
  });

  it('8. Dynamic Workspace Write Permission allows frontend task to fix backend/DB/package/test files inside workspace', () => {
    const res = validateWorkspaceWriteAccess(
      ['public/app.js', 'src/server.js', 'src/db/schema.sql', 'package.json', 'tests/orders.test.js'],
      { workspaceRoot: '/tmp/ws-test', focusPaths: ['public/app.js'], forbiddenPaths: ['.env*', '.git/**'] },
    );
    assert.equal(res.ok, true);
    assert.equal(res.outsideFocusPaths.length, 4);
  });

  it('9. Dynamic Workspace allows creating new nested directories/files via agent-tools write_file & sandbox-tools batch_write_files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-newdir-'));
    try {
      const r1 = await runAgentTools({
        sourceDir: dir,
        allowWrite: true,
        actions: [{ tool: 'write_file', path: 'src/modules/orders/service.js', content: 'export const ok = true;\n' }],
      });
      assert.equal(r1[0].ok, true);
      assert.match(await fs.readFile(path.join(dir, 'src/modules/orders/service.js'), 'utf8'), /ok = true/);

      const r2 = await runSandboxTool({
        tool: 'batch_write_files',
        files: [{ path: 'src/modules/orders/routes.js', content: 'export const routes = [];\n' }],
      }, { sourceDir: dir, allowWrite: true });
      assert.equal(r2.ok, true);
      assert.match(await fs.readFile(path.join(dir, 'src/modules/orders/routes.js'), 'utf8'), /routes/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('10. Secret & protected system paths (.env, .git, .ssh, secrets, credentials, service-account, docker.sock, keys, node_modules) strictly blocked', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-secret-blk-'));
    try {
      const blockedPaths = [
        '.env',
        '.env.local',
        '.git/config',
        '.ssh/id_rsa',
        'config/secrets.json',
        'config/credentials.yaml',
        'service-account-prod.json',
        'docker.sock',
        'certs/server.pem',
        'node_modules/evil/index.js',
      ];
      for (const rel of blockedPaths) {
        const res = await runAgentTools({
          sourceDir: dir,
          allowWrite: true,
          actions: [{ tool: 'write_file', path: rel, content: 'x' }],
        });
        assert.equal(res[0].ok, false, `Expected agent-tools write_file to block ${rel}`);
        assert.equal(isForbiddenWorkspacePath(rel, ['.env*']), true, `Expected scope to block ${rel}`);
        const sbRes = await runSandboxTool({
          tool: 'batch_write_files',
          files: [{ path: rel, content: 'x' }],
        }, { sourceDir: dir, allowWrite: true });
        assert.equal(sbRes.ok, false, `Expected sandbox-tools to block ${rel}`);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('11. .env.example / .env.sample / .env.template remain allowed inside workspace', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-env-tpl-'));
    try {
      for (const rel of ['.env.example', '.env.sample', '.env.template']) {
        const res = await runAgentTools({
          sourceDir: dir,
          allowWrite: true,
          actions: [{ tool: 'write_file', path: rel, content: 'PORT=3000\n' }],
        });
        assert.equal(res[0].ok, true, `Expected ${rel} to be writable`);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('12. Path traversal, external absolute paths, and file:// URIs are rejected outside workspace', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-trav-'));
    try {
      assert.equal(isOutsideWorkspacePath('../outside.js', dir), true);
      assert.equal(isOutsideWorkspacePath('/etc/passwd', dir), true);
      assert.equal(isOutsideWorkspacePath('file:///etc/passwd', dir), true);
      const r1 = await runAgentTools({
        sourceDir: dir,
        allowWrite: true,
        actions: [{ tool: 'write_file', path: '../escape.js', content: 'bad' }],
      });
      assert.equal(r1[0].ok, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('13. Symlink escape inside project directory is rejected by agent-tools & sandbox-tools', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-symlink-'));
    try {
      const ws = path.join(base, 'ws');
      const outside = path.join(base, 'outside.txt');
      await fs.mkdir(ws, { recursive: true });
      await fs.writeFile(outside, 'HOST_SECRET', 'utf8');
      await fs.symlink(outside, path.join(ws, 'leak.txt'));

      const readRes = await runAgentTools({
        sourceDir: ws,
        actions: [{ tool: 'read_file', path: 'leak.txt' }],
      });
      assert.equal(readRes[0].ok, false);

      const writeRes = await runSandboxTool({
        tool: 'batch_write_files',
        files: [{ path: 'leak.txt', content: 'pwn' }],
      }, { sourceDir: ws, allowWrite: true });
      assert.equal(writeRes.ok, false);
      assert.equal(await fs.readFile(outside, 'utf8'), 'HOST_SECRET');
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it('14. pipeline.js forwards escalation flags & lockModel from improveProjectInner to runAgentEdit & actionLoopModel', async () => {
    const src = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
    assert.match(src, /preferStrongModel: Boolean\(opts\?\.preferStrongModel\)/);
    assert.match(src, /allowModelEscalation: opts\?\.allowModelEscalation !== false/);
    assert.match(src, /lockModel: opts\?\.lockModel !== undefined \? Boolean\(opts\.lockModel\) : explicitHubLock/);
    assert.match(src, /expandWorkspace: Boolean\(opts\?\.expandWorkspace\)/);
  });
});
