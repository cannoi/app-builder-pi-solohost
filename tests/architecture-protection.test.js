import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkArchitectureIntegrity, formatArchitectureReport } from '../src/quality/architecture-guard.js';
import { FULL_PROVIDER_CATALOG, SEED_MODELS, BEST_PICKS, ENDED_PROVIDER_IDS } from '../src/ai/hub/catalog.js';
import { AcceptanceState, deriveAcceptanceState } from '../src/projects/acceptance-status.js';

function mkFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-guard-test-'));
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  };
  write('architecture-manifest.json', JSON.stringify({
    schemaVersion: 1,
    manifestVersion: '1.0.0',
    thresholds: { minProviders: 2, minSeedModels: 2, minBestPicks: 1, minEndedProviders: 1, localeCount: 2, minTemplates: 1 },
    components: [
      {
        id: 'provider-hub-seed-data',
        tier: 'P0',
        paths: ['src/ai/hub/data/providers-seed.json', 'src/ai/hub/data/models-seed.json', 'src/ai/hub/data/best-picks-seed.json'],
        affects: 'Provider Hub catalog',
        dependents: ['src/ai/hub/catalog.js'],
        recovery: 'Run import script',
      },
    ],
  }));
  write('src/ai/hub/data/providers-seed.json', JSON.stringify({ providers: [{ id: 'a' }, { id: 'b' }], endedProviders: [{ id: 'old' }] }));
  write('src/ai/hub/data/models-seed.json', JSON.stringify({ models: [{ id: 'm1' }, { id: 'm2' }] }));
  write('src/ai/hub/data/best-picks-seed.json', JSON.stringify({ picks: [{ id: 'p1' }] }));
  write('public/locales/en.json', JSON.stringify({ hello: 'Hello', save: 'Save' }));
  write('public/locales/vi.json', JSON.stringify({ hello: 'Xin chao', save: 'Luu' }));
  write('templates/catalog/catalog.json', JSON.stringify({ templates: [{ id: 't1' }] }));
  write('.gitignore', '/data/\n');
  return { dir, write };
}

describe('Architecture Protection & Output Acceptance Gates', () => {
  it('passes real workspace architecture integrity check with full recovered provider catalog', () => {
    const res = checkArchitectureIntegrity(process.cwd());
    assert.equal(res.ok, true, formatArchitectureReport(res));
    assert.equal(res.warnings.length, 0, formatArchitectureReport(res));
    assert.ok(FULL_PROVIDER_CATALOG.length >= 92, `FULL_PROVIDER_CATALOG=${FULL_PROVIDER_CATALOG.length}`);
    assert.ok(SEED_MODELS.length >= 400, `SEED_MODELS=${SEED_MODELS.length}`);
    assert.ok(BEST_PICKS.length >= 5, `BEST_PICKS=${BEST_PICKS.length}`);
    assert.ok(ENDED_PROVIDER_IDS.size >= 20, `ENDED_PROVIDER_IDS=${ENDED_PROVIDER_IDS.size}`);
  });

  it('blocks missing P0 seed file with actionable remediation metadata', () => {
    const { dir } = mkFixture();
    try {
      fs.unlinkSync(path.join(dir, 'src/ai/hub/data/providers-seed.json'));
      const res = checkArchitectureIntegrity(dir);
      assert.equal(res.ok, false);
      const hit = res.violations.find((v) => v.file === 'src/ai/hub/data/providers-seed.json');
      assert.ok(hit);
      assert.equal(hit.tier, 'P0');
      assert.ok(hit.affects.length > 0);
      assert.ok(hit.dependents.length > 0);
      assert.ok(hit.recovery.length > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks collapsed provider catalog and locale key drift', () => {
    const { dir, write } = mkFixture();
    try {
      write('src/ai/hub/data/providers-seed.json', JSON.stringify({ providers: [{ id: 'only-one' }], endedProviders: [] }));
      write('public/locales/vi.json', JSON.stringify({ hello: 'Xin chao' }));
      write('.gitignore', 'data/\n');
      const res = checkArchitectureIntegrity(dir);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.id === 'provider-catalog-collapsed'));
      assert.ok(res.violations.some((v) => v.id === 'ended-providers-collapsed'));
      assert.ok(res.violations.some((v) => v.id === 'locale-key-drift'));
      assert.ok(res.violations.some((v) => v.id === 'gitignore-unanchored-data'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks PRODUCT_ACCEPTED when frontend HTML, checklist, API, DB, or runtime explicitly fails', () => {
    const base = {
      projectStatus: 'READY',
      missionStatus: 'completed',
      jobStatus: 'completed',
      qa: { passed: true, runtime: 'passed', static: 'passed' },
      acceptance: { productAccepted: true },
    };
    assert.equal(deriveAcceptanceState(base), AcceptanceState.PRODUCT_ACCEPTED);
    for (const flag of ['frontendHtmlOk', 'checklistOk', 'apiOk', 'dbOk', 'runtimeOk']) {
      assert.equal(
        deriveAcceptanceState({ ...base, [flag]: false }),
        AcceptanceState.VERIFICATION_INCOMPLETE,
        `expected VERIFICATION_INCOMPLETE when ${flag}=false`,
      );
      assert.equal(
        deriveAcceptanceState({ ...base, acceptance: { productAccepted: true, [flag]: false } }),
        AcceptanceState.VERIFICATION_INCOMPLETE,
        `expected VERIFICATION_INCOMPLETE when acceptance.${flag}=false`,
      );
    }
  });
});
