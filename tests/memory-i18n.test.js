import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCALES = ['ar', 'de', 'en', 'es', 'fil', 'fr', 'hi', 'id', 'ja', 'ko', 'pt-BR', 'tr', 'vi', 'zh'];

const REQUIRED_NEW_KEYS = [
  'panel.plan.status.draft',
  'panel.plan.status.acceptance_review',
  'panel.plan.approveAndStart',
  'panel.plan.editBtn',
  'panel.plan.qualityLabel',
  'panel.plan.budgetLabel',
  'panel.plan.specTitle',
  'panel.plan.reqMatrixTitle',
  'panel.plan.techSolutionTitle',
  'panel.plan.diffTitle',
  'panel.acceptance.title',
  'panel.acceptance.pass',
  'panel.acceptance.partial',
  'panel.acceptance.fail',
  'panel.acceptance.createAdjustment',
  'panel.acceptance.acceptPartial',
  'panel.memory.searchPlaceholder',
  'panel.memory.searchBtn',
  'panel.memory.openTopicsTitle',
  'panel.memory.noMatches',
  'panel.memory.noOpenTopics',
  'panel.memory.projectMemoryTitle',
  'panel.memory.viewMarkdown',
  'panel.memory.prefsTitle',
  'panel.memory.prefsEnabled',
  'panel.memory.prefsReset',
  'panel.memory.prefsSaved',
  'panel.chat.prefsApplied',
  'panel.autonomy.migratedNotice',
];

test('All 14 UI locales share identical keys including all P0-P5 Panel & Memory keys, with RTL rules and approval/review UI wiring', async () => {
  const enRaw = JSON.parse(await fs.readFile(path.join(ROOT, 'public/locales/en.json'), 'utf8'));
  const enKeys = Object.keys(enRaw).sort();

  for (const k of REQUIRED_NEW_KEYS) {
    assert.ok(enKeys.includes(k), `en.json missing required key: ${k}`);
    assert.ok(String(enRaw[k] || '').trim().length > 0, `en.json key ${k} must be non-empty`);
  }

  for (const loc of LOCALES) {
    const locObj = JSON.parse(await fs.readFile(path.join(ROOT, `public/locales/${loc}.json`), 'utf8'));
    const keys = Object.keys(locObj)
      .filter((k) => !(loc === 'ar' && /^progress\.stepsPlural\.(zero|two|few|many)$/.test(k)))
      .sort();
    assert.deepEqual(keys, enKeys, `public/locales/${loc}.json key set mismatch with en.json`);
    for (const k of REQUIRED_NEW_KEYS) {
      assert.ok(String(locObj[k] || '').trim().length > 0, `${loc}.json missing value for ${k}`);
    }
  }

  const [indexHtml, panelCss, panelJs] = await Promise.all([
    fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8'),
    fs.readFile(path.join(ROOT, 'public/ai-panel.css'), 'utf8'),
    fs.readFile(path.join(ROOT, 'public/ai-panel.js'), 'utf8'),
  ]);

  // UI containers for P0-P4 features
  for (const id of ['panelAutonomyBanner', 'planAcceptanceCard', 'planSpecCard', 'memorySearchCard', 'memoryProjectCard', 'memoryPrefsCard']) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `public/index.html missing #${id}`);
  }

  // RTL support & styling classes
  assert.match(panelCss, /\[dir="rtl"\]/);
  assert.match(panelCss, /\.plan-acceptance-card/);
  assert.match(panelCss, /\.panel-prefs-note/);

  // Explicit planHash + approvedByUser approval & partial acceptance client wiring
  assert.match(panelJs, /approvedByUser:\s*true/);
  assert.match(panelJs, /planHash/);
  assert.match(panelJs, /accept-partial/);
  assert.match(panelJs, /memory\/search/);
});
