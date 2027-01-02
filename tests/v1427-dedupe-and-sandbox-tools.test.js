import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/db.js';
import { ProjectManager } from '../src/projects/manager.js';
import { JobQueue } from '../src/jobs/queue.js';
import { compactToolTranscriptSemantic } from '../src/agent/context-compaction.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { runAgentEdit } from '../src/agent/agent-create.js';
import {
  runSandboxTool,
  validateSandboxToolCode,
  listCustomSandboxToolNames,
  resolveToolsDir,
} from '../src/agent/tools/sandbox-tools.js';

async function withTmpDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1427-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('v1.42.7 ProjectManager.create reuses unfinished/recent duplicate idea beyond 30s and respects forceNew', async () => {
  await withTmpDir(async (tmp) => {
    const dbPath = path.join(tmp, 'factory.db');
    const projectsRoot = path.join(tmp, 'projects');
    const db = openDb(dbPath);
    const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
    const projects = new ProjectManager({ cfg: { projectsDir: projectsRoot }, db, log: noopLog });
    const idea = 'Tạo ứng dụng quán cà phê và cửa hàng nhỏ có thực đơn, giỏ hàng và tổng doanh thu ngày';

    const first = await projects.create({ idea, name: 'Quán Cà Phê Và Cửa' });
    // Simulate a server restart 79 seconds later while the first project is still building/failed
    const past = new Date(Date.now() - 79_000).toISOString();
    db.run('UPDATE projects SET status = ?, created_at = ?, updated_at = ? WHERE id = ?', 'FAILED', past, past, first.id);

    const second = await projects.create({ idea, name: 'Quán Cà Phê Và Cửa' });
    assert.equal(second.id, first.id, 'must reuse existing unfinished project instead of creating -ijzd clone');
    assert.equal(second.slug, first.slug);

    // Different idea must still create a separate project
    const other = await projects.create({ idea: 'Ứng dụng theo dõi chi tiêu gia đình hàng tháng', name: 'Chi Tiêu' });
    assert.notEqual(other.id, first.id);

    // forceNew must explicitly bypass dedupe
    const forced = await projects.create({ idea, name: 'Quán Cà Phê Và Cửa', forceNew: true });
    assert.notEqual(forced.id, first.id);
    assert.notEqual(forced.slug, first.slug);
    db.close?.();
  });
});

test('v1.42.7 JobQueue.findActiveCreateJob detects queued/running identical create_app job', async () => {
  await withTmpDir(async (tmp) => {
    const dbPath = path.join(tmp, 'factory.db');
    const db = openDb(dbPath);
    const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
    const jobs = new JobQueue({ db, log: noopLog });
    const idea = 'Tạo ứng dụng quán cà phê và cửa hàng nhỏ có thực đơn';

    const j1 = jobs.enqueue({ type: 'create_app', projectId: 'proj-1', payload: { idea } });
    const dup = jobs.findActiveCreateJob(idea);
    assert.ok(dup, 'should detect active queued create_app job');
    assert.equal(dup.id, j1.id);

    const unrelated = jobs.findActiveCreateJob('Tạo ứng dụng học từ vựng tiếng Anh');
    assert.equal(unrelated, null);

    // Once completed/failed, it should no longer block a new run
    db.run('UPDATE jobs SET status = ? WHERE id = ?', 'failed', j1.id);
    assert.equal(jobs.findActiveCreateJob(idea), null);
    db.close?.();
  });
});

test('v1.42.7 compactToolTranscriptSemantic tracks exact writeOutcomes (incl. batch_write_files) & customSandboxTools', () => {
  const transcript = [
    {
      iteration: 1,
      actions: [
        { tool: 'read_file', path: 'src/server.js' },
        { tool: 'create_sandbox_tool', name: 'check_routes' },
        {
          tool: 'batch_write_files',
          files: [
            { path: 'public/index.html', content: '<h1>Hi</h1>' },
            { path: 'public/app.js', content: 'console.log(1);' },
            { path: '../evil.js', content: 'bad' },
          ],
        },
      ],
      results: [
        { tool: 'read_file', ok: true, content: 'x'.repeat(2500) },
        { tool: 'create_sandbox_tool', ok: true, toolName: 'check_routes' },
        {
          tool: 'batch_write_files',
          ok: false,
          writtenCount: 1,
          written: [
            { path: 'public/index.html', created: true, changed: true, unchanged: false },
            { path: 'public/app.js', changed: false, unchanged: true },
          ],
          failed: [{ path: '../evil.js', error: 'Unsafe relative path' }],
        },
      ],
    },
  ];
  const { digest, recent } = compactToolTranscriptSemantic(transcript, { keepRecent: 2, resultCharCap: 1800 });
  assert.deepEqual(digest.alreadyInspected, ['src/server.js']);
  assert.deepEqual(digest.alreadyWritten, ['public/index.html']);
  assert.deepEqual(digest.customSandboxTools, ['check_routes']);
  assert.deepEqual(digest.writeOutcomes, [
    { path: 'public/index.html', status: 'created' },
    { path: 'public/app.js', status: 'unchanged' },
    { path: '../evil.js', status: 'failed' },
  ]);
  assert.ok(recent[0].results[0].content.length > 1200, 'must preserve >=1200 chars of inspected file content');
});

test('v1.42.7 runNativeToolLoop surfaces WORKSPACE STATE, redirects once on repeated_tool_batch, and counts batch_write_files', async () => {
  const prompts = [];
  let turn = 0;
  const ai = {
    async complete({ prompt }) {
      prompts.push(prompt);
      turn += 1;
      if (turn === 1) {
        return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      }
      if (turn === 2) {
        // First identical repeat -> should redirect instead of aborting!
        return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      }
      if (turn === 3) {
        return {
          toolCalls: [{
            name: 'batch_write_files',
            args: {
              files: [
                { path: 'a.js', content: 'export const a = 1;' },
                { path: 'b.js', content: 'export const b = 2;' },
              ],
            },
          }],
          provider: 'mock',
          model: 'm1',
        };
      }
      return { toolCalls: [{ name: 'finish', args: { summary: 'Done writing 2 files' } }], provider: 'mock', model: 'm1' };
    },
  };
  const executeTools = async (actions) => actions.map((a) => {
    if (a.tool === 'list_files') return { tool: 'list_files', ok: true, files: ['package.json'] };
    if (a.tool === 'batch_write_files') {
      return {
        tool: 'batch_write_files',
        ok: true,
        writtenCount: 2,
        written: [
          { path: 'a.js', created: true, changed: true, unchanged: false },
          { path: 'b.js', created: true, changed: true, unchanged: false },
        ],
      };
    }
    return { tool: a.tool, ok: true };
  });

  const res = await runNativeToolLoop({
    ai,
    executeTools,
    prompt: 'Build app',
    allowWrite: true,
    allowExec: true,
    customTools: ['route_checker'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.stopReason, 'finish');
  assert.equal(res.writesChanged, 2);
  assert.ok(prompts[1].includes('WORKSPACE STATE:'), 'prompt must show live WORKSPACE STATE');
  assert.ok(prompts[1].includes('route_checker'), 'prompt must list available custom sandbox tools');
  assert.ok(prompts[2].includes('repeated the exact same tool call'), 'must redirect once on first duplicate batch');

  // Verify 2nd repeat still stops safely
  let rTurn = 0;
  const repeatRes = await runNativeToolLoop({
    ai: {
      async complete() {
        rTurn += 1;
        return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      },
    },
    executeTools: async () => [{ tool: 'list_files', ok: true, files: [] }],
    prompt: 'Loop test',
    allowWrite: false,
  });
  assert.equal(repeatRes.stopReason, 'repeated_tool_batch');
  assert.equal(rTurn, 3, 'should stop on the 2nd identical repeat (turn 1 run, turn 2 redirect, turn 3 stop)');
});

test('v1.42.7 runNativeToolLoop & runAgentEdit expose error and errorCode on model_error', async () => {
  await withTmpDir(async (src) => {
    let call = 0;
    const ai = {
      async complete() {
        call += 1;
        if (call === 1) {
          return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'locked-m' };
        }
        const err = new Error('Selected AI model quota exhausted');
        err.code = 'AI_LOCKED_MODEL_EXHAUSTED';
        throw err;
      },
    };
    const editRes = await runAgentEdit({
      ai,
      project: { id: 'p1', slug: 'p1', name: 'P1', idea: 'Cafe' },
      sourceDir: src,
      feedback: 'Customize cafe UI',
      allowBrowser: false,
    });
    assert.equal(editRes.stopReason, 'model_error');
    assert.equal(editRes.errorCode, 'AI_LOCKED_MODEL_EXHAUSTED');
    assert.match(editRes.error, /quota exhausted/i);
    assert.equal(editRes.writesChanged, 0);
  });
});

test('v1.42.7 sandbox tools: workspace status, batch write, policy validation, create/list/run outside sourceDir', async () => {
  await withTmpDir(async (tmp) => {
    const projectDir = path.join(tmp, 'my-cafe');
    const sourceDir = path.join(projectDir, 'source');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'package.json'), JSON.stringify({ name: 'my-cafe', version: '1.0.0', scripts: { start: 'node src/server.js' } }));

    // Policy rejects dangerous code
    assert.equal(validateSandboxToolCode('import { exec } from "node:child_process"; export default () => exec("id");').ok, false);
    assert.equal(validateSandboxToolCode('export default () => process.env.OPENAI_API_KEY;').ok, false);
    assert.equal(validateSandboxToolCode('export default () => fetch("https://example.com");').ok, false);
    assert.equal(validateSandboxToolCode('export default () => eval("1+1");').ok, false);
    assert.equal(validateSandboxToolCode('export default async ({ input }) => ({ sum: input.a + input.b });').ok, true);

    // batch_write_files writes valid files and blocks traversal / .env
    const batchRes = await runSandboxTool({
      tool: 'batch_write_files',
      files: [
        { path: 'src/server.js', content: 'export const ok = true;\n// /health\n' },
        { path: 'public/index.html', content: '<!doctype html><h1>Cafe</h1>' },
        { path: '../escape.js', content: 'nope' },
        { path: '.env', content: 'SECRET=1' },
      ],
    }, { sourceDir, allowWrite: true, preferOverwrite: true });
    assert.equal(batchRes.writtenCount, 2);
    assert.equal(batchRes.failed.length, 2);

    // create_sandbox_tool stores OUTSIDE sourceDir (in <projectDir>/.agent-tools)
    const toolsDir = resolveToolsDir({ sourceDir });
    assert.ok(!toolsDir.startsWith(sourceDir + path.sep), 'custom tools dir must live outside sourceDir');

    const createRes = await runSandboxTool({
      tool: 'create_sandbox_tool',
      name: 'count_js_files',
      description: 'Counts files and echoes input label',
      code: `
        import fs from 'node:fs/promises';
        export default async function({ input, workspaceDir }) {
          const entries = await fs.readdir(workspaceDir);
          return { label: input.label, topEntries: entries.sort() };
        }
      `,
    }, { sourceDir, allowWrite: true });
    assert.equal(createRes.ok, true);

    const listed = await runSandboxTool({ tool: 'list_sandbox_tools' }, { sourceDir });
    assert.equal(listed.count, 1);
    assert.equal(listed.tools[0].name, 'count_js_files');
    assert.deepEqual(await listCustomSandboxToolNames({ sourceDir }), ['count_js_files']);

    const runRes = await runSandboxTool({
      tool: 'run_sandbox_tool',
      name: 'count_js_files',
      input: { label: 'cafe-check' },
    }, { sourceDir, allowExec: true, allowWrite: false });
    assert.equal(runRes.ok, true, `run_sandbox_tool failed: ${runRes.stderr || runRes.error}`);
    assert.equal(runRes.result.label, 'cafe-check');
    assert.ok(runRes.result.topEntries.includes('package.json'));

    // Verify get_workspace_status shows live files, /health, and custom tool
    const status = await runSandboxTool({ tool: 'get_workspace_status' }, { sourceDir });
    assert.equal(status.ok, true);
    assert.equal(status.hasHealthEndpoint, true);
    assert.equal(status.hasPublicIndex, true);
    assert.equal(status.customSandboxTools.length, 1);
    assert.equal(status.customSandboxTools[0].name, 'count_js_files');

    // Verify read-only sandbox run cannot write files inside sourceDir
    await runSandboxTool({
      tool: 'create_sandbox_tool',
      name: 'try_write',
      description: 'Attempts write in read-only run',
      code: `
        import fs from 'node:fs/promises';
        import path from 'node:path';
        export default async function({ workspaceDir }) {
          await fs.writeFile(path.join(workspaceDir, 'blocked.txt'), 'nope');
          return { wrote: true };
        }
      `,
    }, { sourceDir, allowWrite: true });
    const roRun = await runSandboxTool({ tool: 'run_sandbox_tool', name: 'try_write' }, { sourceDir, allowExec: true, allowWrite: false });
    assert.equal(roRun.ok, false, 'read-only run_sandbox_tool must be blocked from writing by Node --permission');
  });
});
