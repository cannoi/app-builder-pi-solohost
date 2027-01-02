import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  generateDesignDirection,
  formatDesignDirectionPrompt,
  computeTemplateSimilarity,
  shouldTriggerRedesignPass,
} from '../src/design/design-direction.js';
import { parseFileBlocks, writeFileBlocksToSandbox } from '../src/agent/file-block-fallback.js';

const ROOT = process.cwd();

test('P1.1: every template that references data/seed.json ships a valid seed.json (commerce >= 6 products)', async () => {
  // `_core` is the generic data-less scaffold: its server reads data/seed.json through readJsonSafe(..., {}) and
  // seed data is authored per product, so it intentionally ships no seed.json (asserted below). Only templates
  // that ship their own domain data are required to carry a valid seed.json.
  const templates = [];
  const domainsDir = path.join(ROOT, 'templates', 'domains');
  for (const entry of await fs.readdir(domainsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) templates.push(path.join('domains', entry.name));
  }
  assert.ok(templates.length >= 10, `expected >= 10 domain templates, got ${templates.length}`);

  let checked = 0;
  for (const rel of templates) {
    const dir = path.join(ROOT, 'templates', rel);
    const serverSrc = await fs.readFile(path.join(dir, 'src', 'server.js'), 'utf8').catch(() => '');
    if (!/seed\.json/.test(serverSrc)) continue;
    checked += 1;
    const seedPath = path.join(dir, 'data', 'seed.json');
    const raw = await fs.readFile(seedPath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.ok(parsed && typeof parsed === 'object', `${rel}: seed.json must be an object`);
    assert.ok(parsed.en || parsed.vi || Object.keys(parsed).length > 0, `${rel}: seed.json must not be empty`);
    if (rel.endsWith('commerce')) {
      assert.ok(Array.isArray(parsed.en?.products) && parsed.en.products.length >= 6, 'commerce en.products must have >= 6 items');
      assert.ok(Array.isArray(parsed.vi?.products) && parsed.vi.products.length >= 6, 'commerce vi.products must have >= 6 items');
    }
  }
  assert.ok(checked >= 10, `expected >= 10 templates referencing seed.json, checked ${checked}`);
});

test('P1.1: commerce components.css enforces [hidden] { display: none !important; }', async () => {
  const css = await fs.readFile(path.join(ROOT, 'templates', 'domains', 'commerce', 'public', 'components.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*;?\s*\}/i);
});

test('P1.3: generateDesignDirection returns distinct palettes tailored per industry', () => {
  const salon = generateDesignDirection('Ứng dụng đặt lịch tiệm tóc nữ', 'tpl-1');
  const expense = generateDesignDirection('Sổ chi tiêu gia đình hàng ngày', 'tpl-2');
  const shop = generateDesignDirection('Cửa hàng bán túi xách nhỏ', 'tpl-3');

  assert.equal(salon.industry, 'beauty');
  assert.equal(expense.industry, 'finance');
  assert.equal(shop.industry, 'shop');
  assert.notEqual(salon.colors[0], expense.colors[0]);
  assert.equal(salon.colors.length, 3);
  const prompt = formatDesignDirectionPrompt(salon);
  assert.match(prompt, /CSS :root tokens/);
  assert.match(prompt, /--primary:/);
});

test('P1.4: computeTemplateSimilarity triggers redesign above 0.85 and clears when redesigned', () => {
  const starterHtml = '<div class="app-shell"><nav class="app-sidebar"><a class="nav-link">Home</a></nav><main class="app-main"><section class="card"><h1>Title</h1></section></main></div>';
  const starterCss = '.app-shell { display: grid; background: #0b1220; color: #fff; } .app-main { display: flex; } .card { background: #111; }';
  const sameSim = computeTemplateSimilarity({
    currentHtml: starterHtml.replace('Title', 'My App'),
    currentCss: starterCss,
    starterHtml,
    starterCss,
  });
  assert.equal(shouldTriggerRedesignPass(sameSim), true, `expected > 0.85, got ${sameSim}`);

  const redesignedHtml = '<header class="salon-hero"><h1 class="brand-title">Tiệm Tóc</h1></header><section class="booking-grid"><article class="service-card"></article></section>';
  const redesignedCss = '.salon-hero { background: #fcf6f8; color: #be185d; font-family: Georgia, serif; } .booking-grid { display: grid; grid-template-columns: repeat(3, 1fr); }';
  const diffSim = computeTemplateSimilarity({
    currentHtml: redesignedHtml,
    currentCss: redesignedCss,
    starterHtml,
    starterCss,
  });
  assert.equal(shouldTriggerRedesignPass(diffSim), false, `expected <= 0.85, got ${diffSim}`);
});

test('P1.6: parseFileBlocks and writeFileBlocksToSandbox write valid files and block traversal', async () => {
  const text = [
    'Here are the files:',
    '=== FILE: public/index.html ===',
    '```html',
    '<!doctype html><html><body><h1>Hi</h1></body></html>',
    '```',
    '=== FILE: ../escape.txt ===',
    '```txt',
    'evil',
    '```',
    '=== FILE: server.js ===',
    '```js',
    'console.log("ok");',
    '```',
  ].join('\n');

  const blocks = parseFileBlocks(text);
  assert.equal(blocks.length, 2);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'p16-blocks-'));
  try {
    const written = await writeFileBlocksToSandbox(tmp, blocks);
    assert.deepEqual(written.sort(), ['public/index.html', 'server.js']);
    const existsEscape = await fs.stat(path.join(tmp, '..', 'escape.txt')).then(() => true, () => false);
    assert.equal(existsEscape, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('P1.1b: _core scaffold has no seed.json by design and reads it through a safe default', async () => {
  const coreServer = await fs.readFile(path.join(ROOT, 'templates', '_core', 'src', 'server.js'), 'utf8');
  assert.match(coreServer, /readJsonSafe\(path\.join\(ROOT_DIR, 'data', 'seed\.json'\), \{\}\)/, '_core must tolerate a missing seed.json');
  await assert.rejects(fs.access(path.join(ROOT, 'templates', '_core', 'data', 'seed.json')), 'no fake seed may be shipped for _core');
});
