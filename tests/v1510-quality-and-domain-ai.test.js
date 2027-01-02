import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { verifyRealBackendContract } from '../src/quality/backend-contract.js';
import {
  classifyDomainWithAi,
  inferRequirementsFromIdea,
  inferRequirementsWithAi,
  traceRequirementsAgainstSource,
  mergeBlueprintRequirements,
} from '../src/quality/traceability.js';
import { runIndependentProductQa } from '../src/quality/independent-qa.js';
import { evaluateOriginality } from '../src/jobs/originality.js';
import { isWeakCodingModel, modelTier } from '../src/ai/hub/model-strength.js';

async function mkTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

test('v1.51.0: verifyRealBackendContract detects local api() fetch wrappers without FORM_MISSING_API_CALL', async () => {
  const dir = await mkTempDir('v1510-contract-');
  try {
    await writeFiles(dir, {
      'package.json': JSON.stringify({ name: 'shop-ca-phe', version: '1.0.0', type: 'module' }),
      'src/server.js': `
        import express from 'express';
        import { DatabaseSync } from 'node:sqlite';
        const app = express();
        const db = new DatabaseSync('./data/coffee.db');
        app.get('/health', (req, res) => res.json({ ok: true }));
        app.get('/api/items', (req, res) => res.json({ items: [] }));
        app.post('/api/items', (req, res) => {
          if (!req.body?.name) return res.status(400).json({ error: 'Name required' });
          res.status(201).json({ id: 1 });
        });
        app.post('/api/orders', (req, res) => res.status(201).json({ id: 1, total: 50000 }));
      `,
      'public/index.html': `<!doctype html><html lang="vi"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cà Phê</title></head><body><h1>Cà Phê</h1><form id="orderForm"><input id="customerName" required><button type="submit">Đặt món</button></form><script type="module" src="/app.js"></script></body></html>`,
      'public/app.js': `
        async function api(url, opts = {}) {
          const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        }
        async function loadItems() {
          const data = await api('/api/items?pageSize=100');
          return data.items || [];
        }
        document.getElementById('orderForm').addEventListener('submit', async (e) => {
          e.preventDefault();
          await api('/api/orders', { method: 'POST', body: JSON.stringify({ customerName: 'An' }) });
          await loadItems();
        });
      `,
    });

    const contract = await verifyRealBackendContract(dir);
    assert.equal(contract.ok, true, `Expected contract ok, got issues: ${JSON.stringify(contract.issues)}`);
    assert.ok(contract.metrics.uiFetchEndpoints.includes('/api/items'));
    assert.ok(contract.metrics.uiFetchEndpoints.includes('/api/orders'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.51.0: AI contextual domain classification syncs across independent-qa & traceability with single call and fallback only on error/invalid', async () => {
  const dir = await mkTempDir('v1510-domain-ai-');
  try {
    await writeFiles(dir, {
      'package.json': JSON.stringify({ name: 'flashcards-study', version: '1.0.0', type: 'module' }),
      'Dockerfile': 'FROM node:22-alpine\n',
      'docker-compose.yml': 'services:\n  app:\n    build: .\n',
      'config_options.yml': 'title: Flashcards\n',
      'src/server.js': `
        import express from 'express';
        import { DatabaseSync } from 'node:sqlite';
        const app = express();
        const db = new DatabaseSync('./data/flashcards.db');
        app.get('/health', (req, res) => res.json({ ok: true }));
        app.get('/api/cards', (req, res) => res.json({ cards: [] }));
        app.post('/api/cards', (req, res) => {
          if (!req.body?.front) return res.status(400).json({ error: 'front required' });
          res.status(201).json({ id: 1, front: req.body.front, back: req.body.back || '' });
        });
        app.put('/api/cards/:id', (req, res) => res.json({ ok: true }));
        app.delete('/api/cards/:id', (req, res) => res.json({ ok: true }));
      `,
      'public/styles.css': `
        :root { --bg: #0f172a; --ink: #f8fafc; --accent: #38bdf8; }
        body { font-family: system-ui, sans-serif; margin: 0; background: var(--bg); color: var(--ink); }
        .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; padding: 16px; }
        @media (max-width: 768px) { .grid { grid-template-columns: 1fr; } }
      `,
      'public/index.html': `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Thẻ Ghi Nhớ Học Tập</title><link rel="stylesheet" href="/styles.css"></head><body><main class="grid"><header><h1>Thẻ Ghi Nhớ Học Tập</h1><p>Công cụ giúp học viên ôn luyện trí nhớ theo từng cặp câu hỏi và đáp án hàng ngày với thống kê tiến độ rõ ràng.</p></header><form id="cardForm"><label for="front">Câu hỏi mặt trước</label><input id="front" placeholder="Nhập câu hỏi"><label for="back">Đáp án mặt sau</label><input id="back" placeholder="Nhập đáp án"><button type="submit">Thêm thẻ mới</button></form><section aria-label="Ôn tập"><button type="button" id="flipBtn">Lật thẻ để ôn tập</button><div id="progress">Tiến độ ôn luyện: 0 / 0 thẻ đã thuộc</div></section></main><script type="module" src="/app.js"></script></body></html>`,
      'public/app.js': `
        async function loadCards() {
          const r = await fetch('/api/cards');
          return r.json();
        }
        document.getElementById('cardForm').addEventListener('submit', async (e) => {
          e.preventDefault();
          await fetch('/api/cards', { method: 'POST', body: JSON.stringify({ front: 'Q', back: 'A' }) });
          await loadCards();
        });
        document.getElementById('flipBtn').onclick = () => {};
      `,
    });

    // Subtle phrase without English keyword hints — relies on contextual AI in Vietnamese
    const subtleViIdea = 'Ôn luyện trí nhớ theo từng cặp câu hỏi và đáp án hàng ngày cho học viên';
    let calls = 0;
    const mockAi = {
      status: () => ({ configured: true }),
      completeJson: async ({ prompt }) => {
        calls += 1;
        assert.match(prompt, /USER REQUEST:/);
        return { json: { domain: 'education' } };
      },
    };

    const qa = await runIndependentProductQa(dir, {
      idea: subtleViIdea,
      name: 'Thẻ Ghi Nhớ Học Tập',
      runtimeOk: true,
      language: 'vi',
      runProbe: false,
      ai: mockAi,
    });

    assert.equal(calls, 1, 'Expected exactly 1 contextual AI domain classification call');
    assert.equal(qa.domain, 'education');
    assert.equal(qa.domainSource, 'ai');
    assert.equal(qa.requirements.domain, 'education');
    assert.equal(qa.requirements.domainSource, 'ai');
    assert.equal(qa.trace.coreFailed, 0, `Unexpected trace core failures: ${JSON.stringify(qa.trace.rows.filter((r) => r.priority === 'CORE_REQUIRED' && r.status !== 'IMPLEMENTED_STATIC'))}`);
    assert.equal(qa.acceptance.accepted, true, `Expected QA acceptance passed, got: ${JSON.stringify(qa.acceptance)}`);

    // Subsequent calls with same AI instance + idea MUST reuse cache (0 extra AI calls)
    const again = await classifyDomainWithAi(subtleViIdea, { ai: mockAi });
    assert.equal(again.domain, 'education');
    assert.equal(calls, 1, 'Must NOT call AI repeatedly for same idea');

    // Multilingual prompt with mock AI (French)
    let frCalls = 0;
    const frAi = {
      status: () => ({ configured: true }),
      completeJson: async () => {
        frCalls += 1;
        return { json: { domain: 'notes' } };
      },
    };
    const frMatrix = await inferRequirementsWithAi('Gestionnaire de tâches quotidiennes et rappels personnels', { language: 'fr', ai: frAi });
    assert.equal(frCalls, 1);
    assert.equal(frMatrix.domain, 'notes');
    assert.equal(frMatrix.domainSource, 'ai');

    // Invalid AI domain triggers fallback cleanly
    const invalidAi = {
      status: () => ({ configured: true }),
      completeJson: async () => ({ json: { domain: 'totally-not-a-domain' } }),
    };
    const fbFromInvalid = await classifyDomainWithAi('Tạo shop bán cà phê với giỏ hàng và đơn hàng', { ai: invalidAi });
    assert.equal(fbFromInvalid.domain, 'commerce');
    assert.equal(fbFromInvalid.source, 'fallback');

    // AI error triggers fallback cleanly
    const errAi = {
      status: () => ({ configured: true }),
      completeJson: async () => { throw new Error('provider timeout'); },
    };
    const fbFromErr = await classifyDomainWithAi('Tạo ứng dụng thẻ ghi nhớ học tập', { ai: errAi });
    assert.equal(fbFromErr.domain, 'education');
    assert.equal(fbFromErr.source, 'fallback');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.51.0: traceRequirementsAgainstSource handles blueprint MUST checks & appJs evidence', async () => {
  let matrix = inferRequirementsFromIdea('Tạo shop bán cà phê', { language: 'vi', domain: 'commerce', domainSource: 'ai' });
  matrix = mergeBlueprintRequirements(matrix, {
    acceptance: [
      { id: 'acc_ui_render', description: 'Primary UI renders', level: 'MUST', verifiableBy: 'ui_render' },
      { id: 'acc_crud_persist', description: 'Data persists after restart', level: 'MUST', verifiableBy: 'persistence_restart' },
      { id: 'acc_validation', description: 'Invalid input returns 400', level: 'MUST', verifiableBy: 'api_crud' },
    ],
  });

  const trace = traceRequirementsAgainstSource(matrix, {
    server: `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync('./data/cafe.db');
      app.get('/health', (req, res) => res.json({ ok: true }));
      app.get('/api/menu', (req, res) => res.json([]));
      app.post('/api/orders', (req, res) => {
        if (!req.body?.items?.length) return res.status(400).json({ error: 'invalid' });
        res.status(201).json({ id: 1, total: 100 });
      });
    `,
    html: '<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><h1>Quán Cà Phê</h1><form><input name="item"><button>Đặt món</button></form><table></table></body></html>',
    appJs: `
      const res = await fetch('/api/menu');
      await fetch('/api/orders', { method: 'POST', body: '{}' });
      // cart and order management with category pricing
      const cart = []; const orderStatus = 'new'; const price = 35000;
    `,
    pkg: JSON.stringify({ name: 'cafe-shop', dependencies: {} }),
    meta: { domain: 'commerce', originalTemplateUntouched: false },
    runtimeOk: true,
  });

  assert.equal(trace.coreFailed, 0, `Expected 0 failed core reqs, got: ${JSON.stringify(trace.rows.filter((x) => x.priority === 'CORE_REQUIRED' && x.status !== 'IMPLEMENTED_STATIC'))}`);
  assert.equal(trace.coreCoveredStatically, true);
});

test('v1.51.0: evaluateOriginality downgrades ui-similarity:public/app.js when HTML & copy are customized, and scaledown is tier C', async () => {
  assert.equal(modelTier('openrouter/scaledown/toolcall-fast'), 'C');
  assert.equal(isWeakCodingModel('openrouter/scaledown/toolcall-fast'), true);

  const tplDir = await mkTempDir('v1510-tpl-');
  const appDir = await mkTempDir('v1510-app-');
  try {
    const sharedAppJs = Array.from({ length: 45 }, (_, i) => `async function op${i}(payload) { const res = await fetch('/api/items/' + ${i}, { method: 'POST', body: JSON.stringify(payload) }); return res.json(); }`).join('\n');
    await writeFiles(tplDir, {
      'package.json': JSON.stringify({ name: 'tpl-crud' }),
      'public/index.html': '<!doctype html><html><head><title>Template Crud</title></head><body><h1>Workspace Items</h1><button>Create Record</button><button>Filter List</button><button>Export CSV</button><button>Settings</button></body></html>',
      'public/styles.css': ':root { --brand: #112233; --accent: #445566; } body { color: var(--brand); }',
      'public/app.js': sharedAppJs,
    });
    await writeFiles(appDir, {
      'package.json': JSON.stringify({ name: 'coffee-house-unique' }),
      '.gitignore': 'node_modules/\n.env\n',
      '.env': 'SESSION_SECRET=abc1234567890unique_secret_val\n',
      'public/index.html': `<!doctype html><html lang="vi"><head><title>Hương Việt Coffee</title></head><body><header><nav><a href="#menu">Thực Đơn Cà Phê</a><a href="#orders">Đơn Đang Pha</a></nav></header><main><section class="hero-shop"><h2>Pha Chế Thủ Công Mỗi Sáng</h2><p>Chọn hạt Arabica Cầu Đất, Robusta Buôn Ma Thuột rang xay nguyên chất.</p></section><form id="coffeeForm"><label>Tên món cà phê</label><input id="drinkName"><button type="submit">Thêm Vào Giỏ Hàng</button></form></main></body></html>`,
      'public/styles.css': ':root { --brand: #6f4e37; --accent: #d97706; } body { color: var(--brand); }',
      'public/app.js': sharedAppJs,
      'src/server.js': `import express from 'express'; import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('./data/coffee_unique.db');`,
    });

    const og = await evaluateOriginality({ sourceDir: appDir, templateDir: tplDir });
    const appJsCheck = og.checks.find((c) => c.id === 'ui-similarity:public/app.js');
    assert.ok(appJsCheck, 'Expected ui-similarity:public/app.js check');
    assert.equal(appJsCheck.severity, 'medium', 'Customized HTML domain pack must downgrade app.js similarity to non-blocking medium');
    const highBlockers = og.checks.filter((c) => !c.ok && c.severity === 'high');
    assert.equal(highBlockers.length, 0, `Expected no high originality blockers, got: ${JSON.stringify(highBlockers)}`);
  } finally {
    await fs.rm(tplDir, { recursive: true, force: true });
    await fs.rm(appDir, { recursive: true, force: true });
  }
});

test('v1.51.0: pipeline invariants — honest improve failure flag, AI domain synced to QA, and version 1.51.0', async () => {
  const [pipelineJs, pkgRaw] = await Promise.all([
    fs.readFile(path.resolve('./src/jobs/pipeline.js'), 'utf8'),
    fs.readFile(path.resolve('./package.json'), 'utf8'),
  ]);

  assert.match(pipelineJs, /\.\.\.\(!applied && result\?\.alreadySatisfied !== true \? \{ failed: true, error: failReason \} : \{\}\)/);
  assert.match(pipelineJs, /shouldTriggerRedesignPass\(similarity\) && !appActuallyCustomized && !loopBlockedByProvider/);
  assert.match(pipelineJs, /domain:\s*analysis\?\.domainSource !== 'local-fallback'/);
  assert.match(pipelineJs, /domain:\s*project\?\.analysis\?\.domainSource !== 'local-fallback'/);
  const ver = String(JSON.parse(pkgRaw).version || '');
  assert.match(ver, /^1\.(?:5[1-9]|[6-9]\d|\d{3,})\.\d+$/, `Expected version >= 1.51.0, got ${ver}`);
});

