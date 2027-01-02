import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { classifyFailure, FAILURE_CLASS } from '../src/testing/classify-failure.js';
import { runNodeTests } from '../src/testing/engine.js';
import { execNamed, supportsLinuxNamespaceSandbox } from '../src/engineering/executor/exec.js';

async function withTmpDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1588-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('v1.58.8 repro #1: repeatedBatchCount resets after real write progress', async () => {
  let turn = 0;
  const ai = {
    async complete() {
      turn += 1;
      // Turn 1: list_files
      if (turn === 1) return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      // Turn 2: repeat list_files (1st repeat -> redirect, repeatedBatchCount = 1)
      if (turn === 2) return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      // Turn 3: real write progress (must clear seen AND reset repeatedBatchCount = 0!)
      if (turn === 3) return { toolCalls: [{ name: 'write_file', args: { path: 'a.js', content: 'export const a = 1;\n' } }], provider: 'mock', model: 'm1' };
      // Turn 4: list_files after write (fresh after seen.clear())
      if (turn === 4) return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      // Turn 5: repeat list_files once again (should redirect, NOT stop as repeated_tool_batch!)
      if (turn === 5) return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      // Turn 6: finish cleanly
      return { toolCalls: [{ name: 'finish', args: { summary: 'Done after isolated repeats separated by progress' } }], provider: 'mock', model: 'm1' };
    },
  };
  const executeTools = async (actions) => actions.map((a) => {
    if (a.tool === 'write_file') return { tool: 'write_file', ok: true, path: a.path, created: true, changed: true };
    return { tool: a.tool, ok: true, files: ['a.js'] };
  });

  const res = await runNativeToolLoop({
    ai,
    executeTools,
    prompt: 'Build app',
    allowWrite: true,
    allowExec: true,
    limits: { maxIterations: 8, maxToolCalls: 20 },
  });

  assert.equal(res.stopReason, 'finish', `expected finish, got ${res.stopReason}`);
  assert.equal(res.ok, true);
  assert.equal(res.writesChanged, 1);
});

test('v1.58.8 repro #2: historyBlock preserves newest tool result intact (never raw JSON slice)', async () => {
  const prompts = [];
  const hugeText = 'OLD_NOISE_'.repeat(1200);
  const newestMarker = 'NEWEST_RESULT_MUST_SURVIVE_1588';
  let turn = 0;

  const ai = {
    async complete({ prompt }) {
      prompts.push(prompt);
      turn += 1;
      if (turn === 1) return { toolCalls: [{ name: 'list_files', args: {} }], provider: 'mock', model: 'm1' };
      if (turn === 2) return { toolCalls: [{ name: 'read_file', args: { path: 'src/server.js' } }], provider: 'mock', model: 'm1' };
      return { toolCalls: [{ name: 'finish', args: { summary: 'ok' } }], provider: 'mock', model: 'm1' };
    },
  };
  const executeTools = async (actions) => actions.map((a) => {
    if (a.tool === 'list_files') {
      return {
        tool: 'list_files',
        ok: true,
        files: Array.from({ length: 120 }, (_, i) => `very/long/directory/path/segment/${i}/${hugeText.slice(0, 60)}.js`),
      };
    }
    if (a.tool === 'read_file') {
      return { tool: 'read_file', ok: true, path: 'src/server.js', content: `// ${newestMarker}\nexport const ok = true;\n` };
    }
    return { tool: a.tool, ok: true };
  });

  await runNativeToolLoop({
    ai,
    executeTools,
    prompt: 'Inspect server',
    allowWrite: false,
    limits: { maxIterations: 5, maxToolCalls: 10 },
  });

  const turn3Prompt = prompts[2] || '';
  assert.ok(
    turn3Prompt.includes(newestMarker),
    'Newest tool result marker was truncated away from TOOL HISTORY!',
  );
  const markerIdx = turn3Prompt.indexOf('TOOL HISTORY');
  assert.ok(markerIdx >= 0, 'Expected TOOL HISTORY section in prompt');
  const jsonStart = turn3Prompt.indexOf('{', markerIdx);
  const jsonChunk = turn3Prompt.slice(jsonStart).split('\n\n')[0];
  assert.doesNotThrow(() => JSON.parse(jsonChunk), 'TOOL HISTORY JSON must remain valid JSON (not chopped mid-string)');
});

test('v1.58.8 repro #3: readCache re-serves actual content when original read was evicted from history', async () => {
  const fileBody = 'export const UNIQUE_READCACHE_BODY_1588 = 42;\n';
  let readExecCalls = 0;
  let capturedReReadResult = null;
  let turn = 0;

  const ai = {
    async complete() {
      turn += 1;
      if (turn === 1) return { toolCalls: [{ name: 'read_file', args: { path: 'src/core.js' } }], provider: 'mock', model: 'm1' };
      // Write another file so seen clears (simulating real multi-step editing) + push turn 1 out of keepRecent=2 history
      if (turn === 2) return { toolCalls: [{ name: 'write_file', args: { path: 'other1.js', content: 'export const x = 1;\n' } }], provider: 'mock', model: 'm1' };
      if (turn === 3) return { toolCalls: [{ name: 'list_files', args: { dir: 'b' } }], provider: 'mock', model: 'm1' };
      if (turn === 4) return { toolCalls: [{ name: 'list_files', args: { dir: 'c' } }], provider: 'mock', model: 'm1' };
      // Re-read src/core.js after it was evicted from TOOL HISTORY (readCache still holds it!)
      if (turn === 5) return { toolCalls: [{ name: 'read_file', args: { path: 'src/core.js' } }], provider: 'mock', model: 'm1' };
      return { toolCalls: [{ name: 'finish', args: { summary: 'ok' } }], provider: 'mock', model: 'm1' };
    },
  };
  const executeTools = async (actions) => actions.map((a) => {
    if (a.tool === 'read_file') {
      readExecCalls += 1;
      return { tool: 'read_file', ok: true, path: 'src/core.js', content: fileBody };
    }
    if (a.tool === 'write_file') {
      return { tool: 'write_file', ok: true, path: a.path, created: true, changed: true };
    }
    return { tool: 'list_files', ok: true, files: [`${a.dir}/x.js`] };
  });

  const res = await runNativeToolLoop({
    ai,
    executeTools,
    prompt: 'Inspect core.js',
    allowWrite: true,
    limits: { maxIterations: 8, maxToolCalls: 15 },
  });

  const turn5 = res.transcript.find((t) => t.iteration === 5);
  capturedReReadResult = turn5?.results?.[0];
  assert.ok(capturedReReadResult, 'Expected turn 5 read_file result');
  assert.equal(readExecCalls, 1, 'Should serve evicted read from readCache without re-reading disk unnecessarily');
  assert.ok(
    typeof capturedReReadResult.content === 'string' && capturedReReadResult.content.includes('UNIQUE_READCACHE_BODY_1588'),
    `Expected cached content to be returned when evicted from TOOL HISTORY, got: ${JSON.stringify(capturedReReadResult)}`,
  );
});

test('v1.58.8 repro #4: classifyFailure recognizes OS sandbox unavailable as ENV_SANDBOX_UNAVAILABLE (aiRepair=false)', () => {
  const cls = classifyFailure('OS-level namespace sandbox unavailable for allowChildProcess (set PAF_ALLOW_UNISOLATED_CHILD_PROCESS=1 only inside an already-isolated container)');
  assert.equal(cls.class, FAILURE_CLASS.ENV_SANDBOX_UNAVAILABLE);
  assert.equal(cls.aiRepair, false);
});

test('v1.58.8 repro #5: exec wrapper does NOT bind-mount /opt inside Linux namespace sandbox', async () => {
  if (!supportsLinuxNamespaceSandbox()) {
    return; // environment lacks unshare
  }
  await withTmpDir(async (dir) => {
    const pkgPath = path.join(dir, 'package.json');
    const probePath = path.join(dir, 'probe.mjs');
    await fs.writeFile(pkgPath, JSON.stringify({ name: 'opt-probe', type: 'module', scripts: { test: 'node probe.mjs' } }));
    await fs.writeFile(
      probePath,
      [
        "import { spawnSync } from 'node:child_process';",
        "const r = spawnSync('ls', ['/opt'], { encoding: 'utf8' });",
        "if (r.status === 0) {",
        "  console.log('OPT_VISIBLE:' + String(r.stdout || '').trim().replace(/\\n/g, ','));",
        "  process.exit(2);",
        "}",
        "console.log('OPT_BLOCKED:' + (r.stderr || r.error?.code || r.status));",
      ].join('\n'),
    );
    const res = await execNamed('npm.test', [], { projectRoot: dir, allowChildProcess: true, timeoutMs: 15_000 });
    assert.equal(res.ok, true, `Expected /opt to be blocked inside sandbox, got stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stdout, /OPT_BLOCKED:/);
  });
});

test('v1.58.8 repro #6: runNodeTests classifies OS sandbox unavailable as skipped/unverified (never failed)', async () => {
  await withTmpDir(async (dir) => {
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'sandbox-unavail', type: 'module', scripts: { test: 'node --test tests/a.test.js' } }),
    );
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'tests/a.test.js'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    );
    // Run in a child Node process with ENGINEERING_OS_SANDBOX=0 to avoid poisoning cachedLinuxNsSandbox in this process
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { runNodeTests } from './src/testing/engine.js'; const r = await runNodeTests(${JSON.stringify(dir)}, { timeoutMs: 10000 }); console.log(JSON.stringify(r));`,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, ENGINEERING_OS_SANDBOX: '0', BUILDER_SANDBOX_WORKER_URL: '', PAF_ALLOW_UNISOLATED_CHILD_PROCESS: '0' },
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(out.trim().split('\n').pop());
    assert.equal(parsed.status, 'skipped', `Expected skipped/NOT_TESTED, got ${JSON.stringify(parsed)}`);
    assert.equal(parsed.unverified, true);
    assert.equal(parsed.envFailure, 'ENV_SANDBOX_UNAVAILABLE');
  });
});

test('v1.58.8: buildProjectContextSnapshot forwards AI-selected skills into loadAgentSkillsForTask', async () => {
  const { buildProjectContextSnapshot } = await import('../src/agent/project-context.js');
  const { listSkillCatalog } = await import('../src/agent/skills-loader.js');
  const catalog = await listSkillCatalog({ packageRoot: process.cwd() });
  assert.ok(catalog.length >= 1, 'Expected at least 1 packaged skill');
  const chosen = catalog[0].name;
  await withTmpDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'skill-wire', type: 'module' }));
    const snap = await buildProjectContextSnapshot(dir, {
      prompt: 'Generic unrelated prompt',
      selectedSkills: [chosen],
    });
    assert.ok(
      snap.skills.some((s) => s.id === chosen),
      `Expected AI-selected skill "${chosen}" to load, got: ${JSON.stringify(snap.skills.map((s) => s.id))}`,
    );
  });
});

test('v1.58.8: runAgentCreate returns writtenFiles & missingRequiredFiles on partial repeated_tool_batch stop', async () => {
  const { runAgentCreate } = await import('../src/agent/agent-create.js');
  await withTmpDir(async (dir) => {
    let call = 0;
    const ai = {
      async complete() {
        call += 1;
        if (call === 1) {
          return {
            provider: 'mock',
            model: 'm1',
            toolCalls: [{ name: 'write_file', args: { path: 'package.json', content: JSON.stringify({ name: 'partial', type: 'module' }) } }],
          };
        }
        return {
          provider: 'mock',
          model: 'm1',
          toolCalls: [{ name: 'list_files', args: {} }],
        };
      },
    };
    const res = await runAgentCreate({
      ai,
      project: { id: 'p-partial', slug: 'partial-app', name: 'Partial App', idea: 'Simple app' },
      plan: { title: 'Partial App' },
      dest: dir,
      langOpts: { selectedLocale: 'en' },
    });
    assert.equal(res.ok, false);
    assert.equal(res.partialCheckpoint, true);
    assert.ok(Array.isArray(res.writtenFiles) && res.writtenFiles.includes('package.json'));
    assert.ok(Array.isArray(res.missingRequiredFiles) && res.missingRequiredFiles.includes('public/index.html'));
    assert.equal(res.stopReason, 'repeated_tool_batch');
  });
});
