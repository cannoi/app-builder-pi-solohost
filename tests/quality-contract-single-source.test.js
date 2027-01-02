import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QUALITY_CONTRACT_VERSION,
  QUALITY_THRESHOLDS,
  requireEvidenceStatus,
  evaluateQualityContract,
  formatQualityCard,
} from '../src/quality/contract.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('all 5 quality modules import directly from src/quality/contract.js (single source of truth)', async () => {
  assert.equal(QUALITY_CONTRACT_VERSION, '1.24.0');
  const consumers = [
    'src/jobs/product-checklist.js',
    'src/templates/first-run-quality.js',
    'src/upe/quality-engine.js',
    'src/testing/test-plan-generator.js',
    'src/panel/acceptance-matrix.js',
  ];
  for (const rel of consumers) {
    const src = await fs.readFile(path.join(ROOT, rel), 'utf8');
    assert.match(src, /from\s+['"][^'"]*quality\/contract\.js['"]/, `${rel} must import thresholds/weights from quality/contract.js`);
  }
});

test('requireEvidenceStatus forbids PASS without evidenceRef or HTTP-200-only probe', () => {
  const noEv = requireEvidenceStatus('PASS', null);
  assert.equal(noEv.status, 'NOT_TESTED');
  assert.equal(noEv.downgradedFrom, 'PASS');

  const httpOnly = requireEvidenceStatus('PASS', 'http://127.0.0.1:8080/ 200', { httpOnly: true });
  assert.equal(httpOnly.status, 'NOT_TESTED');
  assert.match(httpOnly.reason, /HTTP 200 alone/i);

  const valid = requireEvidenceStatus('PASS', 'playwright://artifacts/desktop.png');
  assert.equal(valid.status, 'PASS');
});

test('evaluateQualityContract and formatQualityCard produce green/yellow/red plain-language cards accurately', () => {
  const fullPass = evaluateQualityContract({
    product: { status: 'PASS', score: 85, evidenceRef: 'product://check' },
    visual: { status: 'PASS', score: 92, evidenceRef: ['artifacts/desktop.png', 'artifacts/tablet.png', 'artifacts/mobile.png'] },
    backend: { status: 'PASS', score: 100, evidenceRef: 'backend://sqlite-restart' },
    solohost: { status: 'PASS', score: 100, evidenceRef: 'solohost://gate' },
    acceptance: { mustCount: 3, mustPass: 3, mustFail: 0, mustPartial: 0, evidenceRef: ['a1', 'a2', 'a3'] },
  });
  assert.equal(fullPass.verdict, 'PASS');
  assert.equal(fullPass.ok, true);
  assert.ok(fullPass.overallScore >= QUALITY_THRESHOLDS.BACKEND_MIN);

  const greenCard = formatQualityCard(fullPass, { language: 'vi', screenshots: ['artifacts/desktop.png'] });
  assert.equal(greenCard.badge, 'green');
  assert.equal(greenCard.items.length, 5);
  assert.equal(greenCard.screenshots.length, 1);

  const missingChromium = evaluateQualityContract({
    product: { status: 'PASS', score: 80, evidenceRef: 'product://ok' },
    visual: { status: 'NOT_TESTED', score: null, reason: 'Chromium missing' },
    backend: { status: 'PASS', score: 100, evidenceRef: 'backend://ok' },
    solohost: { status: 'PASS', score: 100, evidenceRef: 'solohost://ok' },
    acceptance: { mustCount: 2, mustPass: 2, mustFail: 0, mustPartial: 0, evidenceRef: ['r1', 'r2'] },
  });
  assert.equal(missingChromium.verdict, 'NOT_TESTED');
  const yellowCard = formatQualityCard(missingChromium, { language: 'vi' });
  assert.equal(yellowCard.badge, 'yellow');

  const broken = evaluateQualityContract({
    product: { status: 'PASS', score: 70, evidenceRef: 'p' },
    visual: { status: 'PASS', score: 90, evidenceRef: 'v' },
    backend: { status: 'FAIL', score: 45, evidenceRef: 'b' },
    solohost: { status: 'PASS', score: 100, evidenceRef: 's' },
    acceptance: { mustCount: 2, mustPass: 1, mustFail: 1, mustPartial: 0, evidenceRef: ['r1'] },
  });
  assert.equal(broken.verdict, 'FAIL');
  assert.equal(formatQualityCard(broken, { language: 'en' }).badge, 'red');
});
