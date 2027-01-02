import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execControlled, buildNodePermissionArgs, supportsNodePermission } from '../src/engineering/executor/exec.js';
import { isAllowedRequestHost, isSameOriginMutationAllowed } from '../src/security/access-auth.js';
import { loadAgentSkillsForTask, parseAgentSkillFrontmatter } from '../src/agent/skills-loader.js';
import { BUILTIN_SKILLS, matchSkillsForTask } from '../src/agent/project-context.js';
import { classifyJobFailure, RECOVERY_STATES } from '../src/jobs/retry-policy.js';
import { createAgentLifecycleHooks, AGENT_LIFECYCLE_EVENTS } from '../src/agent/lifecycle-hooks.js';
import { resolvePinnedPublicAddress } from '../src/agent/tools/web-research.js';
import { runUnifiedAgentTask, createModeAdapter } from '../src/agent/unified-runtime.js';
import { runVerifiedRepairLoop } from '../src/engineering/orchestrator/repair-loop.js';
import { applyEdits } from '../src/agent/apply-edit.js';
import { agentLifecycleHooks } from '../src/agent/lifecycle-hooks.js';
import { JobQueue } from '../src/jobs/queue.js';
import { openDb } from '../src/storage/db.js';

import * as agentFacade from '../src/ai/agent/index.js';
import * as intelFacade from '../src/ai/intelligence/index.js';
import * as memoryFacade from '../src/ai/memory/index.js';
import * as engFacade from '../src/ai/engineering/index.js';
import * as verifyFacade from '../src/verification/index.js';
import * as workspaceFacade from '../src/workspace/index.js';

test('G01: sandbox enforces Node permission model, blocks outbound network, and allows host child loopback tests', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1586-g01-'));
  try {
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'g01-app',
      type: 'module',
      scripts: { test: 'node tests/api.test.js' },
    }));
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmp, 'tests'), { recursive: true });

    if (supportsNodePermission()) {
      const noChild = buildNodePermissionArgs({ command: 'node.test', projectRoot: tmp, cwd: tmp, allowChildProcess: false });
      assert.ok(noChild.includes('--permission'), 'expected --permission flag');
      assert.ok(!noChild.includes('--allow-child-process'), 'AI sandbox must not grant child_process by default');

      const withChild = buildNodePermissionArgs({ command: 'npm.test', projectRoot: tmp, cwd: tmp, allowChildProcess: true });
      assert.ok(withChild.includes('--allow-child-process'), 'host npm.test runner may spawn app server');
    }

    // 1) Parent test spawns child src/server.js and connects over loopback via shared ports file + NODE_OPTIONS
    await fs.writeFile(path.join(tmp, 'src/server.js'), `
import http from 'node:http';
const s = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});
s.listen(0, '127.0.0.1', () => console.log('PORT:' + s.address().port));
`);
    await fs.writeFile(path.join(tmp, 'tests/api.test.js'), `
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const p = spawn(process.execPath, ['src/server.js'], { stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
p.stdout.on('data', (d) => { out += d; });
await new Promise((r) => setTimeout(r, 350));
const m = out.match(/PORT:(\\d+)/);
if (!m) { p.kill(); throw new Error('Child server failed to start'); }
try {
  const res = await fetch('http://127.0.0.1:' + Number(m[1]) + '/health');
  const body = await res.json();
  assert.equal(body.ok, true);
  console.log('LOOPBACK_OK');
} finally {
  p.kill();
}
`);
    const apiRes = await execControlled(['npm', 'test'], { cwd: tmp, projectRoot: tmp, timeoutMs: 10_000, allowChildProcess: true });
    assert.equal(apiRes.ok, true, `expected child loopback api test to pass: ${apiRes.stderr}`);
    assert.match(apiRes.stdout || '', /LOOPBACK_OK/);

    // 2) Outbound network must still be blocked even when allowChildProcess is true
    await fs.writeFile(path.join(tmp, 'tests/net.test.js'), `
import net from 'node:net';
try {
  const s = net.connect({ host: '1.1.1.1', port: 80 });
  s.on('error', (e) => { console.log(e.code); process.exit(0); });
  setTimeout(() => process.exit(2), 1500);
} catch (e) {
  console.log(e.code);
  process.exit(0);
}
`);
    const netRes = await execControlled(['node', 'tests/net.test.js'], { cwd: tmp, projectRoot: tmp, timeoutMs: 5_000, allowChildProcess: true });
    assert.equal(netRes.ok, true, `expected net guard error caught cleanly: ${netRes.stderr}`);
    assert.match(netRes.stdout || '', /ERR_SANDBOX_NETWORK_DENIED/);

    // 3) Agent tool runner keeps allowChildProcess disabled
    const aiToolsSrc = await fs.readFile(path.resolve('src/ai/agent-tools.js'), 'utf8');
    assert.ok(!/allowChildProcess\s*:\s*true/.test(aiToolsSrc), 'agent-tools.js must never enable allowChildProcess');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('G02: Host DNS-rebinding guard and CSRF origin/fetch-site guard', () => {
  assert.equal(isAllowedRequestHost({ headers: { host: 'evil.example' } }), false);
  assert.equal(isAllowedRequestHost({ headers: { host: 'localhost:3000' } }), true);
  assert.equal(isAllowedRequestHost({ headers: { host: '127.0.0.1:3000' } }), true);
  assert.equal(isAllowedRequestHost({ headers: { host: '192.168.1.20:3000' } }), true);
  assert.equal(isAllowedRequestHost({ headers: { host: 'my-app-123.run.app' } }), true);
  assert.equal(isAllowedRequestHost({ headers: { host: 'raspberrypi.local:3000' } }), true);

  assert.equal(isSameOriginMutationAllowed({ method: 'GET', headers: { host: 'localhost:3000', origin: 'https://evil.example' } }), true);
  assert.equal(isSameOriginMutationAllowed({ method: 'POST', headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' } }), false);
  assert.equal(isSameOriginMutationAllowed({ method: 'POST', headers: { host: 'localhost:3000', origin: 'https://evil.example' } }), false);
  assert.equal(isSameOriginMutationAllowed({ method: 'POST', headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } }), true);
});

test('G03: two-phase frontmatter skills loader, word-boundary Vietnamese+English match, and testing-verification builtin', async () => {
  const parsed = parseAgentSkillFrontmatter('---\nname: sqlite-ops\ndescription: Handle SQLite migrations\ntriggers: sqlite, migration\n---\n# Full Body Secret Token', { includeBody: false });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.metadata.name, 'sqlite-ops');
  assert.equal(parsed.body, undefined, 'phase 1 must omit full body');

  assert.ok(BUILTIN_SKILLS.some((s) => s.id === 'testing-verification'), 'testing-verification builtin skill missing');
  const viMatch = matchSkillsForTask({ prompt: 'Viết kiểm thử API và xác minh hồi quy' });
  assert.ok(viMatch.some((s) => s.id === 'testing-verification'), 'Vietnamese prompt should match testing-verification skill');

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1586-skill-'));
  try {
    const skDir = path.join(tmp, '.agents', 'skills', 'sqlite-schema');
    await fs.mkdir(skDir, { recursive: true });
    await fs.writeFile(path.join(skDir, 'SKILL.md'), '---\nname: sqlite-schema\ndescription: Safe SQLite schema migration rules\ntriggers: sqlite, bang du lieu\n---\nALWAYS_USE_TRANSACTIONS\n');
    const unrelated = await loadAgentSkillsForTask({ sourceDir: tmp, prompt: 'Change primary button color to teal', packageRoot: tmp });
    assert.equal(unrelated.length, 0, 'unrelated prompt must not load skill body');

    const matched = await loadAgentSkillsForTask({ sourceDir: tmp, prompt: 'Thêm bảng dữ liệu sqlite cho đơn hàng', packageRoot: tmp });
    assert.equal(matched.length, 1);
    assert.equal(matched[0].name, 'sqlite-schema');
    assert.match(matched[0].instructions, /ALWAYS_USE_TRANSACTIONS/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('G04: retry policy fails fast on non-recoverable errors and schedules WAITING_RETRY on 429', () => {
  for (const code of ['INCOMPLETE_BUILD', 'NO_TOOL_CALL', 'REPEATED_TOOL_BATCH']) {
    const r = classifyJobFailure({ err: Object.assign(new Error(`Stopped: ${code}`), { code }), retryCount: 0 });
    assert.equal(r.shouldRetry, false, `${code} must fail fast`);
  }
  const auth = classifyJobFailure({ err: Object.assign(new Error('HTTP 401 Invalid API key'), { status: 401, code: 'AI_AUTH' }), retryCount: 0 });
  assert.equal(auth.shouldRetry, false);
  assert.equal(auth.recoveryState, RECOVERY_STATES.AUTH_ERROR);

  const billing = classifyJobFailure({ err: Object.assign(new Error('HTTP 402 out of credits'), { status: 402, code: 'BILLING_LIMIT' }), retryCount: 0 });
  assert.equal(billing.shouldRetry, false);
  assert.equal(billing.recoveryState, RECOVERY_STATES.BILLING_LIMIT);

  const rl = classifyJobFailure({
    err: Object.assign(new Error('HTTP 429 Rate limit exceeded'), { status: 429, code: 'AI_RATE_LIMIT', headers: { 'retry-after': '12' } }),
    retryCount: 0,
  });
  assert.equal(rl.shouldRetry, true);
  assert.equal(rl.recoveryState, RECOVERY_STATES.RETRY_SCHEDULED);
  assert.ok(rl.delayMs >= 12_000, `expected Retry-After delay >= 12000ms, got ${rl.delayMs}`);
});

test('G05: create_app interrupted job pauses cleanly with checkpoint preservation instead of wiping', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1586-q-'));
  const db = openDb(tmp);
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const q = new JobQueue({ db, log });
  try {
    const job = q.enqueue({ type: 'create_app', projectId: 'p1', payload: { projectId: 'p1', idea: 'Test app' } });
    db.run("UPDATE jobs SET status = 'running' WHERE id = ?", job.id);
    q.resumeInterrupted();
    const after = q.get(job.id);
    assert.equal(after.status, 'paused', `expected paused for interrupted create_app, got ${after.status}`);
    assert.match(after.error || '', /Resume to continue from the saved files/i);
  } finally {
    db.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('G07 & G08: unified runtime and lifecycle hooks emit full tool, file, and recovery events', async () => {
  for (const ev of ['tool:before', 'tool:after', 'tool:error', 'file:before_write', 'file:after_write', 'recovery:start', 'recovery:complete']) {
    assert.ok(AGENT_LIFECYCLE_EVENTS.includes(ev), `missing lifecycle event: ${ev}`);
  }

  const bus = createAgentLifecycleHooks();
  const seen = [];
  bus.on('task:start', (e) => seen.push(e.event));
  bus.on('task:complete', (e) => seen.push(e.event));
  const res = await runUnifiedAgentTask({
    mode: 'DIAGNOSE',
    request: 'Check server status',
    lifecycleHooks: bus,
    handlers: {
      CODE_EXECUTION: async () => ({ ok: true }),
    },
  });
  assert.equal(res.mode, 'DEBUG');
  assert.ok(seen.includes('task:start') && seen.includes('task:complete'));
  const adapted = createModeAdapter('UPGRADE', async () => ({ ok: true, files: [] }));
  const adaptedRes = await adapted({ request: 'Inspect upgrade', lifecycleHooks: bus });
  assert.equal(adaptedRes.unifiedRuntime.mode, 'UPGRADE');

  // File write hooks from applyEdits + recovery hooks from runVerifiedRepairLoop
  const emitted = [];
  const offBefore = agentLifecycleHooks.on('file:before_write', (e) => emitted.push(e.event));
  const offAfter = agentLifecycleHooks.on('file:after_write', (e) => emitted.push(e.event));
  const offRecStart = agentLifecycleHooks.on('recovery:start', (e) => emitted.push(e.event));
  const offRecEnd = agentLifecycleHooks.on('recovery:complete', (e) => emitted.push(e.event));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1586-hooks-'));
  try {
    const edited = await applyEdits(tmp, [{ path: 'hello.txt', content: 'hi', create: true }]);
    assert.deepEqual(edited.written, ['hello.txt']);
    await runVerifiedRepairLoop({
      sourceDir: tmp,
      validate: async () => ({ status: 'PASS', steps: [] }),
    });
    assert.ok(emitted.includes('file:before_write'));
    assert.ok(emitted.includes('file:after_write'));
    assert.ok(emitted.includes('recovery:start'));
    assert.ok(emitted.includes('recovery:complete'));
  } finally {
    offBefore();
    offAfter();
    offRecStart();
    offRecEnd();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('G14: DNS-pinned SSRF guard blocks loopback and cloud metadata resolution', async () => {
  await assert.rejects(
    () => resolvePinnedPublicAddress('https://rebind.example.com/', async () => [{ address: '127.0.0.1', family: 4 }]),
    (err) => err.code === 'BLOCKED_ADDRESS',
  );
  await assert.rejects(
    () => resolvePinnedPublicAddress('https://meta.example.com/', async () => [{ address: '169.254.169.254', family: 4 }]),
    (err) => err.code === 'BLOCKED_ADDRESS',
  );
  const pub = await resolvePinnedPublicAddress('https://example.com/', async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(pub.address, '93.184.216.34');
  assert.equal(pub.family, 4);
});

test('Target Architecture barrel facades expose core Autonomous AI Software Engineer APIs', () => {
  assert.equal(typeof agentFacade.runUnifiedAgentTask, 'function');
  assert.equal(typeof agentFacade.loadAgentSkillsForTask, 'function');
  assert.equal(typeof agentFacade.agentLifecycleHooks.emit, 'function');

  assert.equal(typeof intelFacade.buildProjectModel, 'function');
  assert.equal(typeof intelFacade.compactToolTranscriptSemantic, 'function');
  assert.equal(typeof intelFacade.buildFingerprint, 'function');

  assert.equal(typeof memoryFacade.PanelMemory, 'function');
  assert.equal(typeof memoryFacade.saveTaskCheckpoint, 'function');
  assert.equal(typeof memoryFacade.refreshProjectBrain, 'function');

  assert.equal(typeof engFacade.execControlled, 'function');
  assert.equal(typeof engFacade.runVerifiedRepairLoop, 'function');
  assert.equal(typeof engFacade.buildNodePermissionArgs, 'function');

  assert.equal(typeof verifyFacade.runStaticTests, 'function');
  assert.equal(typeof verifyFacade.runNodeTests, 'function');
  assert.equal(typeof verifyFacade.scanProject, 'function');

  assert.equal(typeof workspaceFacade.ProjectManager, 'function');
  assert.equal(typeof workspaceFacade.SnapshotStore, 'function');
  assert.equal(typeof workspaceFacade.createProjectZip, 'function');
  assert.equal(typeof agentFacade.createMcpStdioClient, 'function');
  assert.equal(typeof agentFacade.connectMcpServer, 'function');
});

test('G04 regression: OpenRouter HTTP 429 FREE_DAILY_LIMIT / AI_QUOTA fails fast without WAITING_RETRY loop', () => {
  const r = classifyJobFailure({
    err: Object.assign(new Error('Rate limit exceeded: free-models-per-day'), {
      status: 429,
      code: 'AI_QUOTA',
      subCode: 'FREE_DAILY_LIMIT',
    }),
    retryCount: 0,
  });
  assert.equal(r.shouldRetry, false, 'FREE_DAILY_LIMIT must NOT enter WAITING_RETRY');
  assert.equal(r.recoverable, false);
  assert.equal(r.recoveryState, RECOVERY_STATES.BILLING_LIMIT);
  assert.match(r.plainReason, /free-model|quota|without your permission/i);
});

test('G11: stdio JSON-RPC 2.0 MCP client enforces trust/allowlist and completes initialize/list/call/timeout', async () => {
  const { createMcpStdioClient } = await import('../src/agent/mcp-client.js');

  // 1) Refuses untrusted server by default
  const untrusted = createMcpStdioClient({ serverName: 'u', command: process.execPath, args: ['-e', ''], trusted: false });
  await assert.rejects(() => untrusted.connect(), (e) => e.code === 'MCP_UNTRUSTED');

  // 2) Refuses non-allowlisted command
  const denied = createMcpStdioClient({ serverName: 'd', command: 'curl', args: [], trusted: true });
  await assert.rejects(() => denied.connect(), (e) => e.code === 'MCP_COMMAND_DENIED');

  // 3) Connects to real spawned mock stdio MCP server
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1586-mcp-'));
  const srvScript = path.join(tmp, 'mock-mcp.mjs');
  await fs.writeFile(srvScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-mcp', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo input' }, { name: 'hang', description: 'Never responds' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    if (msg.params?.name === 'hang') return;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + (msg.params?.arguments?.text || '') }], isError: false } }) + '\\n');
  }
});
`);
  const client = createMcpStdioClient({
    serverName: 'mock-local',
    command: 'node',
    args: [srvScript],
    trusted: true,
    defaultTimeoutMs: 5000,
  });
  try {
    const init = await client.connect();
    assert.equal(init.ok, true);
    assert.equal(init.serverInfo.name, 'mock-mcp');
    const tools = await client.listTools();
    assert.equal(tools.length, 2);
    const out = await client.callTool('echo', { text: 'xin-chao' });
    assert.equal(out.ok, true);
    assert.equal(out.content[0].text, 'echo:xin-chao');
    await assert.rejects(() => client.callTool('hang', {}, { timeoutMs: 250 }), (e) => e.code === 'MCP_TIMEOUT');
  } finally {
    await client.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
