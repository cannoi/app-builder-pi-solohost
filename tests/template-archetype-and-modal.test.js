import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { detectBriefArchetype } from '../src/panel/brief.js';
import { domainFeatureHints, professionalUiGuard } from '../src/templates/first-run-quality.js';

const ROOT = path.resolve('.');
const TEMPLATES_DIR = path.join(ROOT, 'templates');

test('1. All _core and domain components.css enforce [hidden] { display: none !important; }', async () => {
  const coreCss = await fs.readFile(path.join(TEMPLATES_DIR, '_core/public/components.css'), 'utf8');
  assert.match(coreCss, /\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*;/);

  const domains = await fs.readdir(path.join(TEMPLATES_DIR, 'domains'), { withFileTypes: true });
  for (const d of domains) {
    if (!d.isDirectory() || d.name === 'games-arcade') continue;
    const css = await fs.readFile(path.join(TEMPLATES_DIR, 'domains', d.name, 'public/components.css'), 'utf8');
    assert.match(css, /\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*;/, `Missing [hidden] rule in ${d.name}`);
  }
});

test('2. All domain pack manifests declare archetype=crud-admin', async () => {
  const domains = await fs.readdir(path.join(TEMPLATES_DIR, 'domains'), { withFileTypes: true });
  for (const d of domains) {
    if (!d.isDirectory()) continue;
    const manifest = JSON.parse(await fs.readFile(path.join(TEMPLATES_DIR, 'domains', d.name, 'template.json'), 'utf8'));
    const expected = d.name === 'games-arcade' ? 'canvas-game' : 'crud-admin';
    assert.equal(manifest.archetype, expected, `Expected archetype=${expected} in ${d.name}`);
  }
});

test('3. detectBriefArchetype distinguishes canvas-game, pos-register, and crud-admin', () => {
  assert.equal(detectBriefArchetype('tạo game bắn súng 2d có bảng xếp hạng'), 'canvas-game');
  assert.equal(detectBriefArchetype('Build a 2D arcade space shooter game with waves'), 'canvas-game');
  assert.equal(detectBriefArchetype('Create a simple POS sales app with cart and checkout'), 'pos-register');
  assert.equal(detectBriefArchetype('Quản lý khách hàng CRM và lịch hẹn'), 'crud-admin');
  assert.equal(detectBriefArchetype('Arcade leaderboard only for tracking scores'), 'crud-admin');
});

test('4. selectRealTemplate blocks CRUD domain-games for playable 2D games (runs when acorn is available)', async (t) => {
  let selectRealTemplate;
  try {
    ({ selectRealTemplate } = await import('../src/templates/select-real.js'));
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      t.skip('Skipping selectRealTemplate runtime import because node_modules (acorn) is not installed in sandbox');
      return;
    }
    throw err;
  }
  const gameSel = await selectRealTemplate(TEMPLATES_DIR, 'tạo game bắn súng 2d top-down shooter với nâng cấp vũ khí và leaderboard');
  assert.notEqual(gameSel.templateId, 'domain-games');
  assert.ok(gameSel.templateId === 'domain-games-arcade' || gameSel.templateId === null);
  assert.equal(gameSel.archetype, 'canvas-game');
  assert.match(gameSel.reason, /canvas-game/i);

  const posSel = await selectRealTemplate(TEMPLATES_DIR, 'Create a simple POS sales app for a small shop with cart and checkout');
  assert.equal(posSel.archetype, 'pos-register');
});

test('5. first-run-quality enforces CSS [hidden] hygiene and archetype-specific prompts', () => {
  const guard = professionalUiGuard();
  assert.match(guard, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);

  const posHints = domainFeatureHints('Create a POS sales app with cart and checkout').join('\n');
  assert.match(posHints, /POS REGISTER SCREEN/i);

  const gameHints = domainFeatureHints('tạo game bắn súng 2d').join('\n');
  assert.match(gameHints, /PLAYABLE 2D\/CANVAS GAME/i);
});

test('6. playwright.js detects CSS overrides on [hidden] modals instead of ignoring el.hidden', async () => {
  const pwSrc = await fs.readFile(path.join(ROOT, 'src/testing/playwright.js'), 'utf8');
  assert.match(pwSrc, /cssOverridesHidden/);
  assert.match(pwSrc, /cssHiddenModalBug/);
  assert.doesNotMatch(pwSrc, /const blockingOverlays[\s\S]{0,160}if\s*\(\s*el\.hidden\s*\|\|\s*el\.closest\('\[hidden\]'\)\s*\)\s*return false;/);
});
