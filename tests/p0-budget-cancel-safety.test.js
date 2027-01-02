import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { MissionStore } from '../src/panel/missions.js';
import { checkMissionBudget } from '../src/panel/budget.js';
import { JobQueue } from '../src/jobs/queue.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { runAgentTools } from '../src/ai/agent-tools.js';
import { AIGateway } from '../src/ai/gateway.js';
import { runWithUsageContext } from '../src/ai/usage-context.js';
import { loadConfig } from '../src/config/index.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { PanelService } from '../src/panel/service.js';
import { getUsageContext } from '../src/ai/usage-context.js';
import { registerRoutes } from '../src/api/routes.js';
import { createApp, listen } from '../src/http.js';

async function withStore(t, budget = { maxTokens: 50_000 }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-safety-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const store = new MissionStore(db);
  const mission = store.createMission({
    projectId: 'p1',
    title: 'P0 safety',
    goal: 'Exercise deterministic guards',
    budget,
    tasks: [{ id: 't1', title: 'First task', kind: 'code' }],
  });
  return { dir, db, store, mission };
}

test('token budget stays cumulative after a recovery window resets current-window usage', async (t) => {
  const { store, mission } = await withStore(t);
  store.updateMission(mission.id, {
    usage: { tokens: 0, totalTokens: 50_001, recoveryGrants: 1 },
  });

  const result = checkMissionBudget(store.getMission(mission.id));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'BUDGET_TOKENS');
  assert.match(result.reason, /internal token-enforcement count/i);
  assert.match(result.reason, /not provider billing/i);
});

test('concurrent token reservations are atomic and settled provider usage replaces estimates', async (t) => {
  const { store, mission } = await withStore(t, { maxTokens: 50_000 });
  const reservations = await Promise.all([
    store.reserveAiTokens(mission.id, { reservationId: 'req-a', estimatedTokens: 30_000, jobId: 'job-a' }),
    store.reserveAiTokens(mission.id, { reservationId: 'req-b', estimatedTokens: 30_000, jobId: 'job-b' }),
  ]);
  assert.equal(reservations.filter((reservation) => reservation.ok).length, 1);
  const overBudget = store.reserveAiTokens(mission.id, {
    reservationId: 'req-over',
    estimatedTokens: 20_001,
    jobId: 'job-over',
  });
  assert.equal(overBudget.code, 'BUDGET_TOKENS');

  const accepted = reservations.find((reservation) => reservation.ok);
  const settled = store.settleAiTokens(mission.id, accepted.reservationId, {
    providerTokens: 12_000,
    usageSource: 'provider',
  });
  assert.equal(settled.ok, true);
  const after = store.getMission(mission.id);
  assert.equal(after.usage.reservedTokens, 0);
  assert.equal(after.usage.totalTokens, 12_000);
  assert.equal(after.usage.providerTokens, 12_000);
  assert.equal(after.usage.estimatedTokens, 0);
});

test('a request exactly at the remaining token budget is admitted but no request can follow it', async (t) => {
  const { store, mission } = await withStore(t, { maxTokens: 50_000 });
  const reservation = store.reserveAiTokens(mission.id, {
    reservationId: 'req-exact-fit',
    estimatedInputTokens: 40_000,
    requestedOutputTokens: 10_000,
    estimatedTokens: 50_000,
  });
  assert.equal(reservation.ok, true);
  assert.equal(reservation.maxOutputTokens, 10_000);
  store.settleAiTokens(mission.id, reservation.reservationId, { providerTokens: 50_000, usageSource: 'provider' });
  assert.equal(checkMissionBudget(store.getMission(mission.id)).code, 'BUDGET_TOKENS');
  assert.equal(store.reserveAiTokens(mission.id, {
    reservationId: 'req-after-fit',
    estimatedInputTokens: 1,
    requestedOutputTokens: 1,
  }).code, 'BUDGET_TOKENS');
});

test('unmeasured completed requests consume their conservative reservation without claiming provider usage', async (t) => {
  const { store, mission } = await withStore(t, { maxTokens: 50_000 });
  const reservation = store.reserveAiTokens(mission.id, {
    reservationId: 'req-unknown',
    estimatedTokens: 2_000,
    jobId: 'job-unknown',
  });
  assert.equal(reservation.ok, true);
  store.settleAiTokens(mission.id, reservation.reservationId, { providerTokens: null, usageSource: 'unknown' });

  const usage = store.getMission(mission.id).usage;
  assert.equal(usage.totalTokens, 2_000);
  assert.equal(usage.providerTokens, 0);
  assert.equal(usage.estimatedTokens, 2_000);
});

test('a provider rejection releases reserved tokens but still consumes one AI-call budget unit', async (t) => {
  const { dir, db, store, mission } = await withStore(t, { maxTokens: 50_000, maxAiCalls: 2 });
  const ai = new AIGateway({
    cfg: { dataDir: dir, ai: {} },
    db,
    log: { warn() {}, info() {}, error() {} },
    missionStore: store,
  });
  ai.hub.execute = async ({ budgetGuard }) => {
    const reservation = await budgetGuard.reserve({
      prompt: 'rejected request',
      system: '',
      tools: [],
      images: [],
      maxTokens: 4096,
    });
    await budgetGuard.fail(reservation, Object.assign(new Error('rate limited'), { status: 429 }));
    throw Object.assign(new Error('rate limited'), { status: 429, code: 'AI_QUOTA' });
  };
  await assert.rejects(
    () => ai.complete({ task: 'USER_CHAT', prompt: 'rejected request', missionId: mission.id, jobId: 'job-429' }),
    (error) => error.code === 'AI_QUOTA',
  );
  const usage = store.getMission(mission.id).usage;
  assert.equal(usage.aiCalls, 1);
  assert.equal(usage.totalAiCalls, 1);
  assert.equal(usage.reservedTokens, 0);
  assert.equal(usage.tokens, 0);
  assert.deepEqual(usage.accountedJobIds, ['job-429']);
});

test('job budget reservations admit exact fit and atomically reject aggregate over-budget work', async (t) => {
  const { dir, db } = await withStore(t);
  const ai = new AIGateway({ cfg: { dataDir: dir, ai: {} }, db, log: {} });
  const [first, second] = [
    ai.jobBudgetStore.reserveAiTokens({
      jobId: 'job-concurrent',
      reservationId: 'job-reserve-a',
      estimatedTokens: 300_000,
    }),
    ai.jobBudgetStore.reserveAiTokens({
      jobId: 'job-concurrent',
      reservationId: 'job-reserve-b',
      estimatedTokens: 300_000,
    }),
  ];
  assert.equal([first, second].filter((reservation) => reservation.ok).length, 1);
  assert.equal(ai.jobBudgetStore.getUsage('job-concurrent').reservedTokens, 300_000);

  const exactFit = ai.jobBudgetStore.reserveAiTokens({
    jobId: 'job-exact-fit',
    reservationId: 'job-exact',
    estimatedInputTokens: 499_000,
    requestedOutputTokens: 10_000,
  });
  assert.equal(exactFit.ok, true);
  assert.equal(exactFit.maxOutputTokens, 1_000);
  ai.jobBudgetStore.settleAiTokens('job-exact-fit', exactFit.reservationId, {
    providerTokens: 500_000,
    usageSource: 'provider',
  });
  assert.equal(ai.jobBudgetStore.reserveAiTokens({
    jobId: 'job-exact-fit',
    reservationId: 'after-exact',
    estimatedInputTokens: 1,
    requestedOutputTokens: 1,
  }).code, 'BUDGET_TOKENS');
});

test('job-only AI calls are capped persistently without a mission id', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-job-only-'));
  const databases = [openDb(dir)];
  t.after(async () => {
    for (const database of databases) database.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const [db] = databases;
  const ai = new AIGateway({
    cfg: { dataDir: dir, ai: {} },
    db,
    log: { warn() {}, info() {}, error() {} },
  });
  let providerCalls = 0;
  ai.hub.execute = async ({ budgetGuard }) => {
    const reservation = await budgetGuard.reserve({
      prompt: 'job-only request',
      system: '',
      tools: [],
      images: [],
      maxTokens: providerCalls === 0 ? 1 : 4096,
    });
    providerCalls += 1;
    await budgetGuard.settle(reservation, { tokens: 500_000, usage: { source: 'provider' } });
    return { text: 'ok', provider: 'test', model: 'test', tokens: 500_000, durationMs: 1 };
  };

  await runWithUsageContext({ jobId: 'job-without-mission' }, () => ai.complete({
    task: 'USER_CHAT',
    prompt: 'job-only request',
    maxTokens: 1,
  }));
  assert.equal(ai.jobBudgetStore.getUsage('job-without-mission').usedTokens, 500_000);
  await assert.rejects(
    () => runWithUsageContext({ jobId: 'job-without-mission' }, () => ai.complete({
      task: 'USER_CHAT',
      prompt: 'next request',
      maxTokens: 4096,
    })),
    (error) => error.code === 'BUDGET_TOKENS'
      && /internal token enforcement count/i.test(error.message)
      && /not provider billing/i.test(error.message),
  );
  assert.equal(providerCalls, 1);

  const reopened = openDb(dir);
  databases.push(reopened);
  const restartedGateway = new AIGateway({ cfg: { dataDir: dir, ai: {} }, db: reopened, log: {} });
  assert.equal(restartedGateway.jobBudgetStore.getUsage('job-without-mission').usedTokens, 500_000);
});

test('streaming requests reserve job budget before provider invocation and settle streamed usage', async (t) => {
  const { dir, db } = await withStore(t);
  const ai = new AIGateway({
    cfg: { dataDir: dir, ai: {} },
    db,
    log: { warn() {}, info() {}, error() {} },
  });
  const hub = new AIProviderHub({
    cfg: { ai: {} },
    db: { setting(_key, fallback = null) { return fallback; }, setSetting() {} },
    log: {},
  });
  hub.candidates = () => [{
    conn: { id: 'stream-test', provider: 'openai', models: [{ id: 'test-model', contextWindow: 8192 }] },
    model: 'test-model',
  }];
  let providerCalls = 0;
  let providerMaxTokens = 0;
  let streamMode = 'success';
  hub.adapter = () => ({
    async *stream(request) {
      providerCalls += 1;
      providerMaxTokens = request.maxTokens;
      if (streamMode === 'quota') throw Object.assign(new Error('quota'), { status: 429, code: 'AI_QUOTA' });
      if (streamMode === 'partial') {
        yield { type: 'text', delta: 'partial response' };
        return;
      }
      yield { type: 'usage', usage: { total_tokens: 120 } };
      yield { type: 'done' };
    },
  });
  ai.hub = hub;

  const chunks = [];
  await runWithUsageContext({ jobId: 'stream-job' }, async () => {
    for await (const chunk of ai.stream({
      task: 'USER_CHAT',
      prompt: 'short stream',
      modelRef: 'openai:test-model',
      explicitModel: true,
      maxTokens: 512,
    })) chunks.push(chunk);
  });
  assert.equal(providerCalls, 1);
  assert.ok(providerMaxTokens > 0 && providerMaxTokens <= 512);
  assert.equal(ai.jobBudgetStore.getUsage('stream-job').providerTokens, 120);
  assert.equal(chunks.at(-1).type, 'done');

  streamMode = 'partial';
  await runWithUsageContext({ jobId: 'stream-cancel-job' }, async () => {
    const iterator = ai.stream({
      task: 'USER_CHAT',
      prompt: 'partial stream',
      modelRef: 'openai:test-model',
      explicitModel: true,
      maxTokens: 512,
    })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value.type, 'text');
    await iterator.return();
  });
  const cancelledUsage = ai.jobBudgetStore.getUsage('stream-cancel-job');
  assert.equal(cancelledUsage.reservedTokens, 0);
  assert.ok(cancelledUsage.estimatedTokens > 0);

  streamMode = 'quota';
  await assert.rejects(runWithUsageContext({ jobId: 'stream-quota-job' }, async () => {
    for await (const _chunk of ai.stream({
      task: 'USER_CHAT',
      prompt: 'quota failure',
      modelRef: 'openai:test-model',
      explicitModel: true,
      maxTokens: 512,
    })) { /* consume */ }
  }), (error) => error.code === 'AI_QUOTA');
  const quotaUsage = ai.jobBudgetStore.getUsage('stream-quota-job');
  assert.equal(quotaUsage.reservedTokens, 0);
  assert.equal(quotaUsage.usedTokens, 0);
  assert.equal(quotaUsage.aiCalls, 1);

  streamMode = 'success';
  ai.jobBudgetStore.reserveAiTokens({
    jobId: 'exhausted-stream-job',
    reservationId: 'fill-stream-budget',
    estimatedInputTokens: 500_000,
    requestedOutputTokens: 0,
    estimatedTokens: 500_000,
  });
  ai.jobBudgetStore.settleAiTokens('exhausted-stream-job', 'fill-stream-budget', {
    providerTokens: 500_000,
    usageSource: 'provider',
  });
  await assert.rejects(runWithUsageContext({ jobId: 'exhausted-stream-job' }, async () => {
    for await (const _chunk of ai.stream({
        task: 'USER_CHAT',
        prompt: 'must not reach provider',
        modelRef: 'openai:test-model',
        explicitModel: true,
        maxTokens: 512,
      })) { /* consume */ }
  }), (error) => error.code === 'BUDGET_TOKENS');
  assert.equal(providerCalls, 3);
});

test('AI stream HTTP route assigns a durable turn-scoped job budget identity', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-stream-route-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(dir, 'data');
  cfg.projectsDir = path.join(dir, 'projects');
  cfg.templatesDir = path.resolve('templates');
  cfg.port = 0;
  const db = openDb(cfg.dataDir);
  const log = { info() {}, warn() {}, error() {} };
  let captured;
  let capturedChatJobId = null;
  const ai = {
    stream(options) {
      captured = options;
      return (async function* () { yield { type: 'done' }; })();
    },
    async completeJson() {
      capturedChatJobId = getUsageContext().jobId;
      return { json: { route: 'answer', reply: 'hello' } };
    },
  };
  const app = createApp();
  registerRoutes(app, {
    cfg,
    db,
    log,
    projects: {},
    snapshots: {},
    jobs: { isBusy: () => false, runningJob: () => null, waitingRetryJob: () => null },
    panel: {},
    github: { configured: () => false },
    releases: { list: () => [] },
    runner: { status: () => ({ mode: 'native-preview' }) },
    ai,
  });
  const server = listen(app, {
    port: 0,
    bind: '127.0.0.1',
    publicDir: cfg.publicDir,
    log,
    cfg,
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${origin}/api/ai/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ turnId: 'stream-route-turn', prompt: 'hello' }),
  });
  await response.text();
  assert.equal(response.status, 200);
  assert.equal(captured.jobId, 'stream:stream-route-turn');
  const chatResponse = await fetch(`${origin}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ message: 'hello' }),
  });
  assert.equal(chatResponse.status, 200);
  assert.match(capturedChatJobId, /^chat-route:/);
});

test('mission reservation accounting is not double-counted by job reconciliation', async (t) => {
  const { dir, db, store, mission } = await withStore(t);
  const ai = new AIGateway({
    cfg: { dataDir: dir, ai: {} },
    db,
    log: { warn() {}, info() {}, error() {} },
    missionStore: store,
  });
  ai.hub.execute = async ({ budgetGuard }) => {
    const reservation = await budgetGuard.reserve({
      prompt: 'mission request',
      system: '',
      tools: [],
      images: [],
      maxTokens: 64,
    });
    await budgetGuard.settle(reservation, {
      tokens: 24,
      usage: { total_tokens: 24, source: 'provider' },
    });
    return { text: 'ok', provider: 'test', model: 'test', tokens: 24, durationMs: 1 };
  };
  await runWithUsageContext({ missionId: mission.id, jobId: 'mission-job' }, () => ai.complete({
    task: 'USER_CHAT',
    prompt: 'mission request',
  }));
  const beforeReconcile = store.getMission(mission.id).usage;
  store.recordJobAiUsage(mission.id, { aiCalls: 1, tokens: 24, durationMs: 1, jobId: 'mission-job' });
  const afterReconcile = store.getMission(mission.id).usage;
  assert.equal(afterReconcile.aiCalls, beforeReconcile.aiCalls);
  assert.equal(afterReconcile.totalTokens, beforeReconcile.totalTokens);
  assert.equal(afterReconcile.aiCalls, 1);
  assert.equal(afterReconcile.totalTokens, 24);
});

test('job cancellation reaches AI calls through the inherited job context', async (t) => {
  const { dir, db, store, mission } = await withStore(t, { maxTokens: 50_000, maxAiCalls: 2 });
  const ai = new AIGateway({
    cfg: { dataDir: dir, ai: {} },
    db,
    log: { warn() {}, info() {}, error() {} },
    missionStore: store,
  });
  const queue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} } });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  ai.hub.execute = async ({ signal, budgetGuard }) => {
    assert.ok(signal);
    const reservation = await budgetGuard.reserve({
      prompt: 'queued request',
      system: '',
      tools: [],
      images: [],
      maxTokens: 4096,
    });
    markStarted(signal);
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    await budgetGuard.fail(reservation, Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'AI_CANCELLED' }));
    throw Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'AI_CANCELLED' });
  };
  queue.on('probe', () => ai.complete({ task: 'USER_CHAT', prompt: 'queued request' }));

  const job = queue.enqueue({
    type: 'probe',
    projectId: 'p1',
    payload: { missionId: mission.id },
  });
  const running = queue.kick(job);
  const signal = await started;
  assert.equal(signal.aborted, false);
  assert.equal(queue.requestCancel(job.id).status, 'cancelling');
  await running;

  assert.equal(signal.aborted, true);
  assert.equal(queue.get(job.id).status, 'cancelled');
  const usage = store.getMission(mission.id).usage;
  assert.equal(usage.aiCalls, 1);
  assert.equal(usage.reservedTokens, 0);
});

test('a cancelled queued job never starts when a delayed kick arrives', async (t) => {
  const { db } = await withStore(t);
  const queue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} } });
  let handlerCalls = 0;
  queue.on('probe', async () => {
    handlerCalls += 1;
    return { status: 'done' };
  });

  const job = queue.enqueue({ type: 'probe', projectId: 'p1' });
  assert.equal(queue.requestCancel(job.id).status, 'cancelled');
  await queue.kick(job);
  assert.equal(handlerCalls, 0);
  assert.equal(queue.get(job.id).status, 'cancelled');
});

test('restart recovery settles orphaned job token reservations conservatively', async (t) => {
  const { db } = await withStore(t);
  const queue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} } });
  const job = queue.enqueue({ type: 'create_app', projectId: 'p1' });
  db.run('UPDATE jobs SET status = ? WHERE id = ?', 'running', job.id);
  const reservation = queue.jobTokenBudgetStore.reserveAiTokens({
    jobId: job.id,
    reservationId: 'orphaned-reservation',
    estimatedTokens: 400,
  });
  assert.equal(reservation.ok, true);

  queue.resumeInterrupted();
  const usage = queue.jobTokenBudgetStore.getUsage(job.id);
  assert.equal(queue.get(job.id).status, 'paused');
  assert.equal(usage.usedTokens, 400);
  assert.equal(usage.estimatedTokens, 400);
  assert.equal(usage.reservedTokens, 0);
  assert.equal(usage.aiCalls, 1);
});

test('an active cancellation remains pending until its handler has exited', async (t) => {
  const { db } = await withStore(t);
  const queue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} } });
  let markStarted;
  let finishHandler;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const finish = new Promise((resolve) => { finishHandler = resolve; });
  let handlerCalls = 0;
  queue.on('probe', async () => {
    handlerCalls += 1;
    markStarted();
    await finish;
    return { status: 'done' };
  });

  const job = queue.enqueue({ type: 'probe', projectId: 'p1' });
  const running = queue.kick(job);
  await started;
  const cancelling = queue.requestCancel(job.id);
  assert.equal(cancelling.status, 'cancelling');
  assert.equal(queue.active.has(job.id), true);

  await queue.kick(job);
  assert.equal(handlerCalls, 1);
  finishHandler();
  await running;
  assert.equal(queue.get(job.id).status, 'cancelled');
  assert.equal(queue.active.has(job.id), false);
});

test('rollback waits for active project jobs and marks a restart-interrupted cancellation terminal', async (t) => {
  const { db } = await withStore(t);
  const queue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} } });
  let markStarted;
  let finishHandler;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const finish = new Promise((resolve) => { finishHandler = resolve; });
  queue.on('probe', async () => {
    markStarted();
    await finish;
    return { status: 'done' };
  });
  const job = queue.enqueue({ type: 'probe', projectId: 'p1' });
  const running = queue.kick(job);
  await started;
  const stopped = await queue.cancelProjectAndWait('p1', { timeoutMs: 5 });
  assert.equal(stopped.ok, false);
  assert.deepEqual(stopped.activeJobIds, [job.id]);
  finishHandler();
  await running;

  const interrupted = queue.enqueue({ type: 'probe', projectId: 'p1' });
  db.run('UPDATE jobs SET status = ? WHERE id = ?', 'cancelling', interrupted.id);
  const restartedQueue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} } });
  restartedQueue.resumeInterrupted();
  assert.equal(restartedQueue.get(interrupted.id).status, 'cancelled');
});

test('project restore lock rejects concurrent job creation until filesystem mutation completes', async (t) => {
  const { db } = await withStore(t);
  const queue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} } });
  let releaseMutation;
  const mutationGate = new Promise((resolve) => { releaseMutation = resolve; });
  const mutation = queue.withProjectMutation('p1', async () => {
    await mutationGate;
    return 'restored';
  });
  assert.throws(
    () => queue.enqueue({ type: 'probe', projectId: 'p1' }),
    (error) => error.code === 'PROJECT_MUTATION_IN_PROGRESS' && error.statusCode === 409,
  );
  releaseMutation();
  assert.deepEqual(await mutation, { ok: true, value: 'restored' });
  assert.equal(queue.enqueue({ type: 'probe', projectId: 'p1' }).status, 'queued');
});

test('tool execution stops after cancellation before a late file write', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-tool-cancel-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const controller = new AbortController();
  const lifecycleHooks = {
    async emit(event) {
      if (event === 'tool:before') controller.abort();
    },
  };
  await assert.rejects(
    () => runAgentTools({
      sourceDir: dir,
      actions: [{ tool: 'write_file', path: 'late.js', content: 'must not be written' }],
      allowWrite: true,
      signal: controller.signal,
      lifecycleHooks,
    }),
    (error) => error.code === 'JOB_CANCELLED',
  );
  await assert.rejects(fs.access(path.join(dir, 'late.js')));
});

test('provider requests receive cancellation signals and settle reservations before discarding late results', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-provider-cancel-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const settings = new Map();
  const db = {
    setting(key, fallback = null) { return settings.has(key) ? settings.get(key) : fallback; },
    setSetting(key, value) { settings.set(key, value); },
  };
  const hub = new AIProviderHub({
    cfg: { dataDir: dir, ai: { provider: 'openai' } },
    db,
    log: { warn() {}, info() {}, error() {} },
  });
  hub.upsertConnection({
    id: 'test-openai',
    provider: 'openai',
    apiKey: 'test-key-not-real',
    status: 'VERIFIED',
    models: [{ id: 'gpt-4o-mini', verified: true, available: true, contextWindow: 128_000 }],
  });
  hub.setRouting({ preferredProvider: 'openai', preferredModels: ['openai:gpt-4o-mini'] });

  let markStarted;
  let releaseProvider;
  const providerStarted = new Promise((resolve) => { markStarted = resolve; });
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  let adapterRequest = null;
  let settled = false;
  let reserved = false;
  hub.adapter = () => ({
    async complete(request) {
      adapterRequest = request;
      markStarted();
      await providerGate;
      return { text: 'late result', provider: 'openai', model: 'gpt-4o-mini', tokens: 1, durationMs: 1 };
    },
  });

  const controller = new AbortController();
  const execution = hub.execute({
    task: 'USER_CHAT',
    prompt: 'deterministic test',
    signal: controller.signal,
    budgetGuard: {
      async reserve(request) {
        reserved = true;
        assert.ok(request.maxTokens > 37);
        return { maxOutputTokens: 37, reservationId: 'test-reservation' };
      },
      async settle() { settled = true; },
      async fail() {},
    },
  });
  await providerStarted;
  assert.equal(reserved, true);
  assert.equal(adapterRequest.maxTokens, 37);
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapterRequest.signal.aborted, true);
  releaseProvider();
  await assert.rejects(execution, (error) => error.code === 'AI_CANCELLED');
  assert.equal(settled, true);
});

test('project rollback stops active work and invalidates stale mission and resume state', { timeout: 30_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-rollback-api-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(dir, 'data');
  cfg.projectsDir = path.join(dir, 'projects');
  cfg.templatesDir = path.resolve('templates');
  cfg.port = 0;
  const log = { info() {}, warn() {}, error() {} };
  const db = openDb(cfg.dataDir);
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const ai = { status: () => ({ configured: false }), async complete() { throw new Error('AI should not be called'); } };
  const panel = new PanelService({ cfg, db, ai, projects, jobs, log });
  const app = createApp();
  registerRoutes(app, {
    cfg,
    db,
    log,
    projects,
    snapshots,
    jobs,
    panel,
    github: { configured: () => false },
    releases: { list: () => [] },
    runner: { status: () => ({ mode: 'native-preview' }) },
    ai,
  });
  const server = listen(app, { port: 0, bind: '127.0.0.1', publicDir: path.resolve('public'), log, cfg });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.once('listening', resolve));

  const project = await projects.create({ idea: 'Rollback integration test', name: 'Rollback integration test' });
  const source = projects.sourceDir(project.slug);
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'index.js'), 'baseline');
  const snapshot = await snapshots.create(project, 'before-mission-t2');
  await fs.writeFile(path.join(source, 'index.js'), 'changed');
  await projects.saveMetadata(project, 'action-session.json', { type: 'improve', status: 'paused', resumable: true, feedback: 'stale request' });

  const mission = await panel.createMission({
    projectKey: project.id,
    goal: 'Rollback mission',
    tasks: [{ id: 't1', title: 'Update app', goal: 'Update app', risk: 'low', dependsOn: [] }],
  });
  panel.store.updateMission(mission.id, { status: 'failed' });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  jobs.on('probe', async (_job, { signal }) => {
    markStarted();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return { status: 'stopped' };
  });
  const job = jobs.enqueue({ type: 'probe', projectId: project.id, payload: { projectId: project.id, missionId: mission.id } });
  panel.store.updateMission(mission.id, {
    usage: {
      aiCalls: 4,
      totalAiCalls: 4,
      tokens: 300,
      totalTokens: 350,
      providerTokens: 250,
      estimatedTokens: 100,
      reservedTokens: 90,
      accountedRequestIds: ['prior-request'],
      accountedJobIds: ['prior-job'],
      jobTokenUsage: { 'prior-job': 350 },
      recoveryGrants: 1,
      aiTokenReservations: [{
        id: 'pending-before-rollback',
        jobId: job.id,
        estimatedTokens: 90,
        estimatedInputTokens: 40,
        maxOutputTokens: 50,
        createdAt: new Date().toISOString(),
      }],
    },
  });
  panel.store.updateTask(mission.id, 't1', { status: 'failed', jobId: job.id });
  const running = jobs.kick(job);
  await started;

  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/api/projects/${project.id}/rollback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshotId: snapshot.id }),
  });
  const result = await response.json();
  await running;

  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(await fs.readFile(path.join(source, 'index.js'), 'utf8'), 'baseline');
  assert.equal(jobs.get(job.id).status, 'cancelled');
  const rolledBackMission = panel.store.getMission(mission.id);
  assert.equal(rolledBackMission.status, 'rolled_back');
  assert.equal(rolledBackMission.tasks[0].jobId, null);
  assert.equal(rolledBackMission.usage.aiCalls, 5);
  assert.equal(rolledBackMission.usage.totalAiCalls, 5);
  assert.equal(rolledBackMission.usage.tokens, 390);
  assert.equal(rolledBackMission.usage.totalTokens, 440);
  assert.equal(rolledBackMission.usage.providerTokens, 250);
  assert.equal(rolledBackMission.usage.estimatedTokens, 190);
  assert.equal(rolledBackMission.usage.reservedTokens, 0);
  assert.deepEqual(rolledBackMission.usage.aiTokenReservations, []);
  assert.deepEqual(rolledBackMission.usage.accountedRequestIds, ['prior-request', 'pending-before-rollback']);
  assert.deepEqual(rolledBackMission.usage.accountedJobIds, ['prior-job', job.id]);
  assert.deepEqual(rolledBackMission.usage.jobTokenUsage, { 'prior-job': 350, [job.id]: 90 });
  assert.equal(rolledBackMission.usage.recoveryGrants, 1);
  assert.ok(rolledBackMission.usage.rolledBackAt);
  assert.equal((await projects.readMetadata(project, 'action-session.json')).resumable, false);
  await assert.rejects(() => panel.dispatcher.resume(mission.id), (error) => error.code === 'MISSION_ROLLED_BACK');
});
