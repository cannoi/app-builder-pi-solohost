import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  isDataContentOrSimpleEditIntent,
  runMinimalSyntaxAndImportCheck,
  classifyVerificationFailure,
  validateGeneratedFunctionalTest,
  generateAndRunIntentTest,
} from '../src/testing/intent-test-generator.js';
import {
  isToggleOrActionRoute,
  discoverCollections,
  runApiRoundTrip,
} from '../src/quality/skeleton-guard.js';
import { getVerifyProfile } from '../src/jobs/verify-mode.js';
import { planVerificationScope } from '../src/qa/orchestrator.js';

const XEM_TV_SERVER_JS = `
import http from 'node:http';
const channels = [
  { id: 1, name: 'VTV1', region: 'VN', url: 'https://example.com/vtv1.m3u8' },
  { id: 2, name: 'VTV2', region: 'VN', url: 'https://example.com/vtv2.m3u8' },
  { id: 3, name: 'VTV3', region: 'VN', url: 'https://example.com/vtv3.m3u8' },
  { id: 4, name: 'VTV4', region: 'VN', url: 'https://example.com/vtv4.m3u8' },
  { id: 5, name: 'VTV5', region: 'VN', url: 'https://example.com/vtv5.m3u8' },
  { id: 6, name: 'VTV6', region: 'VN', url: 'https://example.com/vtv6.m3u8' },
  { id: 7, name: 'VTV7', region: 'VN', url: 'https://example.com/vtv7.m3u8' },
  { id: 8, name: 'VTV8', region: 'VN', url: 'https://example.com/vtv8.m3u8' },
  { id: 9, name: 'HTV7', region: 'VN', url: 'https://example.com/htv7.m3u8' },
  { id: 10, name: 'HTV9', region: 'VN', url: 'https://example.com/htv9.m3u8' },
];
const favorites = new Set();

// Simulated express-like declaration comments are not needed; expose real node:http routes
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'GET' && req.url === '/health') {
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'GET' && req.url === '/api/channels') {
    res.end(JSON.stringify(channels));
    return;
  }
  if (req.method === 'GET' && req.url === '/api/favorites') {
    res.end(JSON.stringify(channels.filter((c) => favorites.has(c.id))));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/favorites') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const id = Number(body.channelId || 0);
      if (favorites.has(id)) favorites.delete(id);
      else if (channels.some((c) => c.id === id)) favorites.add(id);
      res.end(JSON.stringify({ ok: true, id }));
    });
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'Not found' }));
});

const port = Number(process.env.PORT || 0);
server.listen(port, process.env.HOST || '127.0.0.1', () => {
  console.log('listening on', server.address().port);
});
`;

test('isToggleOrActionRoute and discoverCollections exclude favorites and SQL toggle handlers while keeping CRUD collections', () => {
  const expressSnippet = `
    app.get('/api/channels', (req, res) => res.json([]));
    app.post('/api/favorites', (req, res) => {
      const row = db.prepare('SELECT id FROM favorites WHERE channelId = ?').get(id);
      if (row) db.prepare('DELETE FROM favorites WHERE channelId = ?').run(id);
      else db.prepare('INSERT INTO favorites (channelId) VALUES (?)').run(id);
      res.json({ ok: true });
    });
    app.post('/api/pin', (req, res) => {
      if (exists) db.prepare('DELETE FROM pins WHERE id = ?').run(id);
      else db.prepare('INSERT INTO pins (id) VALUES (?)').run(id);
      res.json({ ok: true });
    });
    app.get('/api/tasks', (req, res) => res.json([]));
    app.post('/api/tasks', (req, res) => {
      db.prepare('INSERT INTO tasks (title) VALUES (?)').run(req.body.title);
      res.status(201).json({ id: 1 });
    });
  `;
  assert.equal(isToggleOrActionRoute('favorites', expressSnippet), true);
  assert.equal(isToggleOrActionRoute('pin', expressSnippet), true);
  assert.equal(isToggleOrActionRoute('tasks', expressSnippet), false);

  const cols = discoverCollections(expressSnippet, '');
  const names = cols.map((c) => c.name);
  assert.deepEqual(names, ['tasks']);
});

test('Xem TV regression: runApiRoundTrip skips unrelated POST /api/favorites during "Thêm các kênh truyền hình việt nam"', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xemtv-rt-skip-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), XEM_TV_SERVER_JS, 'utf8');
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

    const rt = await runApiRoundTrip(tmpDir, {
      goal: 'Thêm các kênh truyền hình việt nam',
      changedFiles: ['src/server.js'],
    });
    assert.equal(rt.ok, true);
    assert.equal(rt.applicable, false);
    assert.equal(rt.status, 'SKIPPED_OUT_OF_SCOPE');
    assert.equal(rt.classification, 'OUT_OF_SCOPE');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runApiRoundTrip still validates real CRUD POST -> GET -> DELETE collection when matching', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crud-rt-ok-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), `
      import http from 'node:http';
      const tasks = [];
      let seq = 1;
      const app = { get() {}, post() {}, delete() {} }; // route hint
      // app.get('/api/tasks') app.post('/api/tasks')
      const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET' && req.url === '/health') return res.end(JSON.stringify({ ok: true }));
        if (req.method === 'GET' && req.url === '/api/tasks') return res.end(JSON.stringify(tasks));
        if (req.method === 'POST' && req.url === '/api/tasks') {
          let raw = '';
          req.on('data', (c) => { raw += c; });
          req.on('end', () => {
            const body = JSON.parse(raw || '{}');
            const item = { id: seq++, title: body.title || body.name || 'untitled' };
            tasks.push(item);
            res.statusCode = 201;
            res.end(JSON.stringify(item));
          });
          return;
        }
        if (req.method === 'DELETE' && req.url.startsWith('/api/tasks/')) {
          const id = Number(req.url.split('/').pop());
          const idx = tasks.findIndex((t) => t.id === id);
          if (idx >= 0) tasks.splice(idx, 1);
          return res.end(JSON.stringify({ ok: true }));
        }
        res.statusCode = 404;
        res.end('{}');
      });
      server.listen(Number(process.env.PORT || 0), '127.0.0.1');
    `, 'utf8');

    const rt = await runApiRoundTrip(tmpDir, { goal: 'Tạo CRUD quản lý công việc' });
    assert.equal(rt.applicable, true);
    assert.equal(rt.ok, true);
    assert.equal(rt.status, 'PASSED');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('getVerifyProfile and planVerificationScope choose minimal_intent for simple data/UI edits and escalate for publish/CRUD/schema', () => {
  for (const goal of ['Thêm các kênh truyền hình việt nam', 'đổi màu nút đăng ký', 'sửa typo tiêu đề']) {
    assert.equal(isDataContentOrSimpleEditIntent(goal), true, `Expected minimal intent for: ${goal}`);
    const vp = getVerifyProfile({ filesChanged: ['src/server.js'], goal });
    assert.equal(vp.mode, 'minimal_intent');
    assert.equal(vp.runApiRoundTrip, false);
    assert.equal(vp.runRestartPersistence, false);
    assert.equal(vp.runSecurity, false);
    assert.equal(vp.runFullTestSuite, false);
    assert.equal(vp.runIntentFunctionalTest, true);

    const qa = planVerificationScope({ changedFiles: ['src/server.js'], feedback: goal, trigger: 'task' });
    assert.equal(qa.mode, 'impact');
    assert.equal(qa.minimalIntent, true);
    assert.equal(qa.runUnit, false);
    assert.equal(qa.runSecurity, false);
    assert.equal(qa.runApiRoundTrip, false);
    assert.equal(qa.runIntentFunctionalTest, true);
  }

  // Publish & explicit schema/CRUD/auth changes MUST keep full verification
  const publishVp = getVerifyProfile({ filesChanged: ['src/server.js'], goal: 'Thêm các kênh truyền hình việt nam', isPublish: true });
  assert.equal(publishVp.mode, 'full_verify');
  assert.equal(publishVp.runApiRoundTrip, true);
  assert.equal(publishVp.runFullTestSuite, true);

  const schemaQa = planVerificationScope({ changedFiles: ['src/server.js'], feedback: 'Thêm bảng schema migration và đăng nhập auth', trigger: 'task' });
  assert.equal(schemaQa.mode, 'full');
  assert.equal(schemaQa.minimalIntent, false);
  assert.equal(schemaQa.runUnit, true);
  assert.equal(schemaQa.runSecurity, true);
  assert.equal(schemaQa.runApiRoundTrip, true);
});

test('runMinimalSyntaxAndImportCheck passes valid files and catches syntax errors + missing relative imports', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'min-check-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'helper.js'), 'export const answer = 42;\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'ok.js'), 'import http from "node:http";\nimport { answer } from "./helper.js";\nexport const x = [http, answer];\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'bad-import.js'), 'import { nope } from "./missing.js";\nexport default nope;\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'bad-syntax.js'), 'export function broken( { return 1; }\n', 'utf8');

    const okRes = await runMinimalSyntaxAndImportCheck(tmpDir, ['ok.js']);
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.checkedFiles, ['ok.js']);

    const failImport = await runMinimalSyntaxAndImportCheck(tmpDir, ['bad-import.js']);
    assert.equal(failImport.ok, false);
    assert.equal(failImport.failures[0].kind, 'missing_import');
    assert.equal(failImport.failures[0].specifier, './missing.js');

    const failSyntax = await runMinimalSyntaxAndImportCheck(tmpDir, ['bad-syntax.js']);
    assert.equal(failSyntax.ok, false);
    assert.equal(failSyntax.failures[0].kind, 'syntax');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('validateGeneratedFunctionalTest blocks stubs/placeholders/destructive tests and accepts real behavioral tests', () => {
  assert.equal(validateGeneratedFunctionalTest(`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('fake', () => { assert.ok(true); });
  `).ok, false);

  assert.equal(validateGeneratedFunctionalTest(`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    test('exists only', () => { assert.ok(fs.existsSync('src/server.js')); });
  `).ok, false);

  assert.equal(validateGeneratedFunctionalTest(`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('placeholder', async () => {
      const r = await fetch('http://127.0.0.1/verified/path');
      assert.equal(r.status, 200);
    });
  `).ok, false);

  assert.equal(validateGeneratedFunctionalTest(`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    test('destructive', async () => {
      fs.rmSync('tests/other.test.js');
      const r = await fetch('http://127.0.0.1/api/channels');
      assert.equal(r.status, 200);
    });
  `).ok, false);

  const good = validateGeneratedFunctionalTest(`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('channels endpoint returns Vietnamese channels', async () => {
      const res = await fetch('http://127.0.0.1:3000/api/channels');
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(Array.isArray(data) && data.length >= 10);
    });
  `);
  assert.equal(good.ok, true);
});

test('generateAndRunIntentTest executes real temp node:test against spawned server, caches valid result, and cleans up', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'intent-gen-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), XEM_TV_SERVER_JS, 'utf8');

    const generatedScript = `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { spawn } from 'node:child_process';
      import net from 'node:net';
      import path from 'node:path';

      const freePort = () => new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
      });

      test('Vietnamese TV channels are added and served', async () => {
        const port = await freePort();
        const entry = path.join(process.env.APP_SOURCE_DIR, 'src', 'server.js');
        const child = spawn(process.execPath, [entry], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' } });
        try {
          let channels = null;
          for (let i = 0; i < 20; i++) {
            try {
              const r = await fetch(\`http://127.0.0.1:\${port}/api/channels\`);
              if (r.ok) { channels = await r.json(); break; }
            } catch {}
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.ok(Array.isArray(channels), 'Expected /api/channels to return array');
          assert.ok(channels.length >= 10, 'Expected at least 10 Vietnamese channels');
          assert.ok(channels.some((c) => /HTV/i.test(c.name)), 'Expected newly added HTV channel');
        } finally {
          child.kill('SIGKILL');
        }
      });
    `;

    let aiCalls = 0;
    const cache = new Map();
    const aiComplete = async () => {
      aiCalls += 1;
      return '```js\n' + generatedScript + '\n```';
    };

    const beforeFiles = await fs.readdir(tmpDir);
    const first = await generateAndRunIntentTest({
      sourceDir: tmpDir,
      goal: 'Thêm các kênh truyền hình việt nam',
      changedFiles: ['src/server.js'],
      aiComplete,
      cache,
    });
    assert.equal(first.ok, true, first.summary);
    assert.equal(first.status, 'PASSED');
    assert.equal(first.reused, false);
    assert.equal(aiCalls, 1);

    const second = await generateAndRunIntentTest({
      sourceDir: tmpDir,
      goal: 'Thêm các kênh truyền hình việt nam',
      changedFiles: ['src/server.js'],
      aiComplete,
      cache,
    });
    assert.equal(second.ok, true);
    assert.equal(second.reused, true);
    assert.equal(aiCalls, 1);

    const afterFiles = await fs.readdir(tmpDir);
    assert.deepEqual(afterFiles, beforeFiles);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('classifyVerificationFailure separates IN_SCOPE, PRE_EXISTING, ENVIRONMENT, and OUT_OF_SCOPE', () => {
  const outScope = classifyVerificationFailure({
    code: 'API_ROUNDTRIP_FAILED',
    route: '/api/favorites',
    error: 'The record created with POST /api/favorites is not returned by GET /api/favorites',
    goal: 'Thêm các kênh truyền hình việt nam',
  });
  assert.equal(outScope.classification, 'OUT_OF_SCOPE');

  const envErr = classifyVerificationFailure({
    code: 'PREVIEW_FAILED',
    error: 'net::ERR_CERT_COMMON_NAME_INVALID on external CDN',
    goal: 'Thêm các kênh truyền hình việt nam',
  });
  assert.equal(envErr.classification, 'ENVIRONMENT');

  const preExisting = classifyVerificationFailure({
    code: 'API_ROUNDTRIP_FAILED',
    route: '/api/old-endpoint',
    error: 'POST /api/old-endpoint returned 500',
    goal: 'Thêm tính năng mới',
    preExistingErrors: [{ code: 'API_ROUNDTRIP_FAILED', route: '/api/old-endpoint', message: 'POST /api/old-endpoint returned 500' }],
  });
  assert.equal(preExisting.classification, 'PRE_EXISTING');

  const inScope = classifyVerificationFailure({
    code: 'MINIMAL_SYNTAX_OR_IMPORT_FAILED',
    error: 'Syntax error in src/server.js',
    goal: 'Thêm các kênh truyền hình việt nam',
  });
  assert.equal(inScope.classification, 'IN_SCOPE');
});

import { deriveIntentBehaviorContract } from '../src/testing/intent-test-generator.js';
import { validatePlanSchema } from '../src/panel/planner.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';
import { runUnifiedVerification } from '../src/qa/orchestrator.js';

test('Coordinator pre-acceptance intentContract captures requested behavior and skips unrelated checks by default', () => {
  const contract = deriveIntentBehaviorContract({
    goal: 'Add Vietnamese TV channels (VTV1, HTV7) to the channel list',
    displayGoal: 'Thêm các kênh truyền hình việt nam',
    targets: [{ path: 'src/server.js', lines: '1-60' }],
  });
  assert.equal(contract.verificationStrategy, 'minimal_intent');
  assert.equal(contract.primaryAcceptanceCriterion, 'ai_intent_functional_test');
  assert.ok(contract.skipByDefault.includes('full_test_suite'));
  assert.ok(contract.skipByDefault.includes('api_roundtrip'));
  assert.match(contract.functionalTestFocus, /channels|favorites/i);

  const planCheck = validatePlanSchema({
    title: 'Thêm kênh TV Việt Nam',
    tasks: [
      {
        id: 't1',
        title: 'Thêm các kênh truyền hình Việt Nam vào danh sách',
        goal: 'Add Vietnamese TV channels to data seed in src/server.js',
        targets: [{ path: 'src/server.js', lines: '1-60' }],
        acceptance: ['Channel endpoint returns added Vietnamese TV channels'],
      },
      {
        id: 't2',
        title: 'Kiểm tra chức năng',
        goal: 'Verify added Vietnamese TV channels are served cleanly',
        kind: 'verify',
        dependsOn: ['t1'],
        acceptance: ['Intent functional test passes'],
      },
    ],
  }, 10, { requireVerify: true });
  assert.equal(planCheck.ok, true, planCheck.reason);
  assert.equal(planCheck.tasks[0].intentContract.verificationStrategy, 'minimal_intent');
  assert.equal(planCheck.tasks[0].spec.intentContract.primaryAcceptanceCriterion, 'ai_intent_functional_test');
});

test('runUnifiedVerification obeys minimal_intent scope and skips unrelated failing test suite and security scan', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'unified-min-scope-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'tests'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({
      name: 'xemtv-demo',
      version: '1.0.0',
      type: 'module',
      scripts: { test: 'node --test tests/unrelated.test.js' },
    }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), XEM_TV_SERVER_JS, 'utf8');
    await fs.mkdir(path.join(tmpDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'public', 'index.html'), '<!doctype html><html><body><h1>TV</h1></body></html>', 'utf8');
    await fs.writeFile(
      path.join(tmpDir, 'tests', 'unrelated.test.js'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('unrelated failure', () => { assert.fail('must not run during minimal channel edit'); });\n",
      'utf8',
    );

    const out = await runUnifiedVerification({
      sourceDir: tmpDir,
      touchedFiles: ['src/server.js'],
      trigger: 'task',
      feedback: 'Thêm các kênh truyền hình việt nam',
      acceptancePlan: { scopeMode: 'minimal_intent', skipBackendQa: true, skipFullStackUi: true, criteria: [] },
    });
    assert.equal(out.scope.minimalIntent, true);
    assert.equal(out.scope.runUnit, false);
    assert.equal(out.scope.runSecurity, false);
    assert.equal(out.nodeResult.skippedByScope, true);
    assert.equal(out.scan.skippedByScope, true);
    const unitEv = out.qaEvidence.checks.find((c) => c.id === 'unit:node_tests');
    assert.equal(unitEv?.verdict, 'SKIPPED');
    assert.equal(unitEv?.relation, 'UNRELATED');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('PanelEvaluator treats intent_functional_test as primary criterion and ignores OUT_OF_SCOPE / PRE_EXISTING failures', () => {
  const passEval = deterministicEvaluate(
    { id: 't1', kind: 'code', title: 'Thêm kênh' },
    {
      status: 'passed',
      filesChanged: ['src/server.js'],
      checks: [
        { name: 'intent_functional_test', pass: true, priority: 'primary', detail: 'Verified 10 VN channels returned.' },
        { name: 'api_roundtrip', pass: false, classification: 'OUT_OF_SCOPE', detail: 'POST /api/favorites toggle skipped' },
      ],
      errors: [
        { code: 'PRE_EXISTING_WARN', classification: 'PRE_EXISTING', message: 'Pre-existing lint notice' },
      ],
    },
  );
  assert.equal(passEval.resolved, true);
  assert.equal(passEval.decision, 'passed');
  assert.equal(passEval.verificationStatus, 'PASS');

  const failEval = deterministicEvaluate(
    { id: 't1', kind: 'code', title: 'Thêm kênh' },
    {
      status: 'passed',
      filesChanged: ['src/server.js'],
      checks: [
        { name: 'intent_functional_test', pass: false, priority: 'primary', detail: 'GET /api/channels returned 0 HTV channels' },
      ],
      errors: [],
    },
  );
  assert.equal(failEval.resolved, false);
  assert.equal(failEval.verificationStatus, 'FAIL');
});

test('runMinimalSyntaxAndImportCheck reuses cache on unchanged files and generateAndRunIntentTest passes execution flow into AI prompt', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-flow-test-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    await fs.writeFile(path.join(tmpDir, 'src', 'server.js'), XEM_TV_SERVER_JS, 'utf8');

    const synCache = new Map();
    const s1 = await runMinimalSyntaxAndImportCheck(tmpDir, ['src/server.js'], { cache: synCache });
    assert.equal(s1.ok, true);
    assert.equal(s1.reused, false);
    const s2 = await runMinimalSyntaxAndImportCheck(tmpDir, ['src/server.js'], { cache: synCache });
    assert.equal(s2.ok, true);
    assert.equal(s2.reused, true);

    let capturedPrompt = '';
    const res = await generateAndRunIntentTest({
      sourceDir: tmpDir,
      goal: 'Thêm các kênh truyền hình việt nam',
      changedFiles: ['src/server.js'],
      acceptanceCriteria: ['Returns VTV and HTV channels'],
      cache: new Map(),
      aiComplete: async ({ prompt }) => {
        capturedPrompt = prompt;
        return `
          import test from 'node:test';
          import assert from 'node:assert/strict';
          test('syntax sanity via import', async () => {
            const mod = await import('node:fs/promises');
            assert.equal(typeof mod.readFile, 'function');
          });
        `;
      },
    });
    assert.match(capturedPrompt, /EXECUTION FLOW:/);
    assert.match(capturedPrompt, /\/api\/channels/);
    assert.match(capturedPrompt, /ACCEPTANCE CRITERIA:/);
    assert.equal(res.priority, 'primary');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
