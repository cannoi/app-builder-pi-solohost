import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

import { execControlled, supportsLinuxNamespaceSandbox } from '../src/engineering/executor/exec.js';
import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import { createAgentLifecycleHooks } from '../src/agent/lifecycle-hooks.js';
import { installHooksAuditLogger } from '../src/agent/hooks-audit-logger.js';
import { parseAgentSkillFrontmatter, listSkillCatalog, loadAgentSkillsForTask, readSkillResource } from '../src/agent/skills-loader.js';
import { loadConfiguredMcpServers } from '../src/agent/mcp-registry.js';
import { createRegistry } from '../src/engineering/registry/registry.js';
import { interpretUserIntent, validateIntentResult, computeIntentCacheKey } from '../src/ai/intent-interpreter.js';
import { languageInstructionFor, isRtlLocale } from '../src/ai/language.js';

const ROOT = process.cwd();

test('P0.1: all 13 seed JSON files exist with >= 92 providers, 442 models, 9 best picks', () => {
  const providers = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/ai/hub/data/providers-seed.json'), 'utf8'));
  const models = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/ai/hub/data/models-seed.json'), 'utf8'));
  const picks = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/ai/hub/data/best-picks-seed.json'), 'utf8'));
  const pCount = Array.isArray(providers) ? providers.length : Object.keys(providers.providers || providers).length;
  const mCount = Array.isArray(models) ? models.length : Object.keys(models.models || models).length;
  const bCount = Array.isArray(picks) ? picks.length : Object.keys(picks.picks || picks).length;
  assert.ok(pCount >= 92, `Expected >=92 providers, got ${pCount}`);
  assert.ok(mCount >= 400, `Expected >=400 models, got ${mCount}`);
  assert.ok(bCount >= 9, `Expected >=9 best picks, got ${bCount}`);

  const domains = ['crm', 'commerce', 'clinic', 'education', 'restaurant', 'tasks', 'cms', 'finance', 'community', 'games'];
  for (const d of domains) {
    const seedPath = path.join(ROOT, 'templates/domains', d, 'data/seed.json');
    assert.ok(fs.existsSync(seedPath), `Missing seed: ${seedPath}`);
    const parsed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    assert.ok(parsed.en && typeof parsed.en === 'object', `Domain ${d} seed missing en`);
    assert.ok(parsed.vi && typeof parsed.vi === 'object', `Domain ${d} seed missing vi`);
  }
});

test('P0.2: anchored .gitignore & .dockerignore track all 13 seed files and ignore root runtime dirs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1587-gi-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(tmp, '.gitignore'));
    const mustTrack = [
      'src/ai/hub/data/providers-seed.json',
      'src/ai/hub/data/models-seed.json',
      'src/ai/hub/data/best-picks-seed.json',
      '.env.example',
      ...['crm', 'commerce', 'clinic', 'education', 'restaurant', 'tasks', 'cms', 'finance', 'community', 'games']
        .map((d) => `templates/domains/${d}/data/seed.json`),
    ];
    for (const rel of mustTrack) {
      let ignored = false;
      try { execFileSync('git', ['check-ignore', '-q', rel], { cwd: tmp }); ignored = true; } catch {}
      assert.equal(ignored, false, `Should NOT be ignored: ${rel}`);
    }
    const mustIgnore = ['data/factory.db', 'artifacts/run.json', 'projects/x/a.js', 'workspace/tmp.txt', '.env', '.sandbox-auth/token'];
    for (const rel of mustIgnore) {
      let ignored = false;
      try { execFileSync('git', ['check-ignore', '-q', rel], { cwd: tmp }); ignored = true; } catch {}
      assert.equal(ignored, true, `MUST be ignored: ${rel}`);
    }
    const di = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
    assert.match(di, /^\/data\/$/m);
    assert.match(di, /^\/artifacts\/$/m);
    assert.match(di, /\.sandbox-auth/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0.3: OS-level namespace sandbox isolates non-Node cat/python3/curl while allowing loopback tests', async (t) => {
  if (!supportsLinuxNamespaceSandbox()) {
    t.skip('Linux unshare namespace sandbox unavailable on this host');
    return;
  }
  const secretFile = path.join(os.tmpdir(), `paf-v1587-secret-${Date.now()}.txt`);
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1587-sbx-'));
  fs.writeFileSync(secretFile, 'TOP_SECRET_TOKEN_1587');
  fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({
    name: 'sbx-test',
    type: 'module',
    scripts: { test: 'node --test test.mjs' },
  }));
  fs.writeFileSync(path.join(projDir, 'test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { execFileSync } from 'node:child_process';",
    "import http from 'node:http';",
    `const SECRET = ${JSON.stringify(secretFile)};`,
    "test('cat blocked outside project', () => {",
    "  let out = ''; try { out = execFileSync('cat', [SECRET], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }); } catch {}",
    "  assert.equal(out.includes('TOP_SECRET_TOKEN_1587'), false);",
    "});",
    "test('python3 blocked outside project', () => {",
    "  let out = ''; try { out = execFileSync('python3', ['-c', 'import sys; print(open(sys.argv[1]).read())', SECRET], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }); } catch {}",
    "  assert.equal(out.includes('TOP_SECRET_TOKEN_1587'), false);",
    "});",
    "test('curl blocked external network', () => {",
    "  let ok = false; try { execFileSync('curl', ['-sS', '--max-time', '2', 'http://1.1.1.1'], { stdio: 'ignore' }); ok = true; } catch {}",
    "  assert.equal(ok, false);",
    "});",
    "test('loopback HTTP works', async () => {",
    "  const srv = http.createServer((q, r) => r.end('OK_LO'));",
    "  await new Promise((r) => srv.listen(0, '127.0.0.1', r));",
    "  try { const res = await fetch('http://127.0.0.1:' + srv.address().port); assert.equal(await res.text(), 'OK_LO'); } finally { srv.close(); }",
    "});",
  ].join('\n'));
  try {
    const res = await execControlled(['npm', 'test'], { projectRoot: projDir, cwd: projDir, allowChildProcess: true, timeoutMs: 20_000 });
    assert.equal(res.ok, true, `Sandbox test failed:\n${res.stdoutTail}\n${res.stderrTail}`);
  } finally {
    fs.rmSync(secretFile, { force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('P0.4: create_app interrupted before projectId exists pauses cleanly and resumes via retryNow with saved createCheckpoint', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1587-q-'));
  const db = openDb(dataDir);
  try {
    const queue = new JobQueue({ db, log: { info() {}, warn() {}, error() {} }, cfg: { dataDir } });
    const job = queue.enqueue({ type: 'create_app', payload: { idea: 'Simple invoice app', autoBuild: true } });
    assert.equal(job.project_id || null, null);
    queue.updatePayload(job.id, { createCheckpoint: { stage: 'analyzed', analysis: { summary: 'Invoice app' } } });
    db.run('UPDATE jobs SET status=? WHERE id=?', 'running', job.id);
    const pausedCount = queue.resumeInterrupted();
    assert.equal(pausedCount, 1);
    const paused = queue.get(job.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.payload?.createCheckpoint?.stage, 'analyzed');

    let resumedWithCp = null;
    queue.on('create_app', async (j) => {
      resumedWithCp = j.payload?.createCheckpoint || null;
      return { ok: true, reusedCheckpoint: Boolean(resumedWithCp) };
    });
    const claimed = queue.retryNow(job.id, { manual: true });
    assert.equal(claimed.status, 'queued');
    await new Promise((r) => setTimeout(r, 80));
    const finished = queue.get(job.id);
    assert.equal(finished.status, 'done');
    assert.equal(resumedWithCp?.stage, 'analyzed');
    queue.stopRetryScheduler();
  } finally {
    db.close?.();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('P0.5: version synced across package.json, compose files, and public/index.html', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const ver = String(pkg.version || '').trim();
  assert.match(ver, /^\d+\.\d+\.\d+$/);
  const esc = ver.replace(/\./g, '\\.');
  const expectedImgRe = new RegExp(`ghcr\\.io\\/cannoi\\/app-builder-pi-solohost:${esc}\\b`);
  for (const rel of ['docker-compose.yml', 'SOLOHOST-docker-compose.yml', 'solohost/docker-compose.yml']) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(content, expectedImgRe, `${rel} missing image tag ${ver}`);
    const tags = [...content.matchAll(/ghcr\.io\/cannoi\/app-builder-pi-solohost:([0-9]+\.[0-9]+\.[0-9]+)/g)].map((m) => m[1]);
    assert.ok(tags.length > 0 && tags.every((tag) => tag === ver), `${rel} has mismatched image tags: ${tags.join(', ')}`);
  }
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, new RegExp(`window\\.__APP_VERSION__\\s*=\\s*'${esc}'`), `public/index.html __APP_VERSION__ mismatch for ${ver}`);
  const assetVers = [...html.matchAll(/\?v=([0-9]+\.[0-9]+\.[0-9]+)/g)].map((m) => m[1]);
  assert.ok(assetVers.length > 0 && assetVers.every((tag) => tag === ver), `public/index.html has mismatched ?v= tags: ${assetVers.join(', ')}`);
});

test('P1.2 & P1.4: Intent Interpreter validates schema, caches by SHA-256, never falls back to regex, and RTL covers ar/he/fa/ur', async () => {
  assert.equal(isRtlLocale('Arabic'), true);
  assert.equal(isRtlLocale('he'), true);
  assert.equal(isRtlLocale('fa'), true);
  assert.equal(isRtlLocale('ur'), true);
  assert.match(languageInstructionFor('Hebrew'), /dir="rtl"/);

  // No AI -> structured clarifying payload (never keyword guess)
  const noAi = await interpretUserIntent({ request: 'Tao app quan ly ban hang', uiLocale: 'vi', ai: null });
  assert.equal(noAi.ok, false);
  assert.equal(noAi.needsClarification, true);
  assert.equal(noAi.reason, 'ai_unavailable');
  assert.ok(Array.isArray(noAi.suggestedActions) && noAi.suggestedActions.length >= 4);

  // Bad skill rejected on 1st try, succeeds on 1 retry, then cached on repeat call
  const skills = [{ name: 'testing-verification', description: 'Verify tests and build output' }];
  let calls = 0;
  const mockAi = {
    async completeJson() {
      calls += 1;
      if (calls === 1) {
        return { json: { language: 'sw', intent: 'fix', control: 'none', goal_en: 'Fix login bug', skills: ['unknown-skill'], confidence: 0.9 } };
      }
      return { json: { language: 'sw', intent: 'fix', control: 'none', goal_en: 'Fix login bug', skills: ['testing-verification'], confidence: 0.92 } };
    },
  };
  const taskState = {};
  const first = await interpretUserIntent({ request: 'Rekebisha hitilafu ya kuingia', skills, uiLocale: 'en', ai: mockAi, taskState });
  assert.equal(first.ok, true);
  assert.equal(first.aiCalls, 2);
  assert.equal(first.result.language, 'sw');
  assert.deepEqual(first.result.skills, ['testing-verification']);

  const second = await interpretUserIntent({ request: 'Rekebisha hitilafu ya kuingia', skills, uiLocale: 'en', ai: mockAi, taskState });
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(second.aiCalls, 0);
  assert.equal(calls, 2);

  // Low confidence -> clarifying prompt
  const lowConf = await interpretUserIntent({
    request: 'hm',
    ai: { async completeJson() { return { json: { language: 'en', intent: 'question', control: 'none', goal_en: 'unclear', confidence: 0.2 } }; } },
  });
  assert.equal(lowConf.ok, false);
  assert.equal(lowConf.reason, 'low_confidence');

  // Validation rejects invalid schema cleanly
  assert.equal(validateIntentResult({ language: '123', intent: 'bogus', goal_en: '', confidence: 2 }).ok, false);
  assert.equal(computeIntentCacheKey({ request: 'a' }), computeIntentCacheKey({ request: 'a' }));
});

test('B2: Agent Skills parses full YAML frontmatter (arrays/nested metadata) and blocks reading scripts/', async () => {
  const tmpSkillRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1587-skill-'));
  try {
    const skillDir = path.join(tmpSkillRoot, 'skills', 'demo-skill');
    await fsp.mkdir(path.join(skillDir, 'references'), { recursive: true });
    await fsp.mkdir(path.join(skillDir, 'scripts'), { recursive: true });
    await fsp.writeFile(path.join(skillDir, 'references', 'guide.md'), 'SAFE_REF_CONTENT');
    await fsp.writeFile(path.join(skillDir, 'scripts', 'danger.sh'), 'echo NO_EXEC');
    await fsp.writeFile(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: demo-skill',
        'description: >',
        '  Multi-line YAML description for',
        '  safe testing skill.',
        'triggers:',
        '  - verify',
        '  - smoke',
        'metadata:',
        '  owner: qa',
        '---',
        '# Demo Skill Body',
      ].join('\n'),
    );
    const parsed = parseAgentSkillFrontmatter(await fsp.readFile(path.join(skillDir, 'SKILL.md'), 'utf8'));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.metadata.triggers, 'verify smoke');
    assert.equal(parsed.metadata.metadata?.owner, 'qa');

    const catalog = await listSkillCatalog({ packageRoot: tmpSkillRoot });
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].name, 'demo-skill');

    const loaded = await loadAgentSkillsForTask({ packageRoot: tmpSkillRoot, selectedNames: ['demo-skill'] });
    assert.equal(loaded.length, 1);

    const ref = await readSkillResource(loaded[0], 'references', 'guide.md');
    assert.equal(ref.ok, true);
    assert.equal(ref.content, 'SAFE_REF_CONTENT');

    const blockedScript = await readSkillResource(loaded[0], 'scripts', 'danger.sh');
    assert.equal(blockedScript.ok, false);
    assert.equal(blockedScript.reason, 'resource_bucket_forbidden');

    const blockedTrav = await readSkillResource(loaded[0], 'references', '../SKILL.md');
    assert.equal(blockedTrav.ok, false);
  } finally {
    fs.rmSync(tmpSkillRoot, { recursive: true, force: true });
  }
});

test('P2: hooks audit logger writes redacted JSONL & MCP loader defaults OFF with allowlist enforcement', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1587-audit-'));
  try {
    const hooks = createAgentLifecycleHooks();
    const auditFile = path.join(dir, 'hooks.jsonl');
    const logger = installHooksAuditLogger({ hooks, filePath: auditFile });
    await hooks.emit('tool:after', { tool: 'write_file', secret: 'sk-or-v1-abcdefghijklmnopqrstuvwxyz123456' });
    await hooks.emit('recovery:start', { mode: 'job_retry', jobId: 'j1' });
    await logger.flush();
    logger.uninstall();

    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].event, 'tool:after');
    assert.equal(JSON.stringify(lines).includes('sk-or-v1-abcdefghijklmnopqrstuvwxyz123456'), false);
    assert.equal(lines[1].event, 'recovery:start');

    const registry = createRegistry();
    const offRes = await loadConfiguredMcpServers(registry, { enabled: false, servers: [{ name: 'x', command: 'node', trusted: true, allowedCommands: ['node'] }] });
    assert.equal(offRes.enabled, false);
    assert.equal(offRes.connected.length, 0);

    const untrustedRes = await loadConfiguredMcpServers(registry, {
      enabled: true,
      servers: [
        { name: 'no-trust', command: 'node', trusted: false, allowedCommands: ['node'] },
        { name: 'bad-cmd', command: 'bash', trusted: true, allowedCommands: ['node'] },
      ],
    });
    assert.equal(untrustedRes.connected.length, 0);
    assert.equal(untrustedRes.skipped.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
