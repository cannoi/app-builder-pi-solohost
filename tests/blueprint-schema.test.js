import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BLUEPRINT_VERSION,
  computeBlueprintHash,
  normalizeBlueprint,
  validateBlueprint,
  summarizeBlueprintForUser,
} from '../src/blueprint/schema.js';
import {
  DOMAIN_PACK_BLUEPRINTS,
  inferIndustryFromIdea,
  buildDeterministicBlueprint,
  generateBlueprintFromBrief,
  saveBlueprintToDir,
  readBlueprintFromDir,
} from '../src/blueprint/generate.js';

test('inferIndustryFromIdea maps multilingual EN/VI prompts across all 10 domain packs', () => {
  assert.equal(Object.keys(DOMAIN_PACK_BLUEPRINTS).length >= 10, true);
  assert.equal(inferIndustryFromIdea('quản lý bệnh viện thú cưng'), 'clinic');
  assert.equal(inferIndustryFromIdea('small retail boutique inventory & orders'), 'commerce');
  assert.equal(inferIndustryFromIdea('hệ thống CRM chăm sóc khách hàng'), 'crm');
  assert.equal(inferIndustryFromIdea('khóa học online và lớp học'), 'education');
  assert.equal(inferIndustryFromIdea('quản lý bàn và thực đơn nhà hàng'), 'restaurant');
  assert.equal(inferIndustryFromIdea('kanban sprint task board'), 'tasks');
  assert.equal(inferIndustryFromIdea('editorial blog & knowledge cms'), 'cms');
  assert.equal(inferIndustryFromIdea('sổ thu chi và ngân sách cá nhân'), 'finance');
  assert.equal(inferIndustryFromIdea('forum cộng đồng thảo luận'), 'community');
  assert.equal(inferIndustryFromIdea('mini puzzle arcade game'), 'games');
});

test('validateBlueprint enforces required entities, screens, endpoints, MUST criteria, and /data volume', () => {
  const validBp = buildDeterministicBlueprint({ idea: 'Pet clinic management', language: 'English' });
  const okRes = validateBlueprint(validBp);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.blueprint.version, BLUEPRINT_VERSION);
  assert.equal(okRes.blueprint.deployment.dataVolume, '/data');

  const badRes = validateBlueprint({
    industry: 'clinic',
    roles: [],
    entities: [],
    screens: [{ id: 'only-one' }],
    api: [],
    acceptance: [{ text: 'optional', level: 'SHOULD' }],
    deployment: { dataVolume: '/tmp' },
  });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.length >= 5, `Expected validation errors, got: ${JSON.stringify(badRes.errors)}`);
});

test('generateBlueprintFromBrief is deterministic-first, hash-cached, and produces localized plain-language summary', async () => {
  let aiInvocations = 0;
  const fakeAi = async () => {
    aiInvocations += 1;
    return {
      json: {
        appName: 'Happy Paws Vet',
        businessRules: ['Vaccination dates must be logged per pet visit.'],
      },
    };
  };

  const first = await generateBlueprintFromBrief({
    idea: 'ứng dụng quản lý bệnh viện thú cưng Happy Paws',
    language: 'Vietnamese',
    aiComplete: fakeAi,
    useAi: true,
  });
  assert.equal(first.aiCalls, 1);
  assert.equal(aiInvocations, 1);
  assert.equal(first.cached, false);
  assert.equal(first.blueprint.industry, 'clinic');
  assert.equal(first.summary.headline.includes('Bản thiết kế'), true);
  assert.ok(first.summary.storageSummary.includes('/data'));

  // Repeat call hits hash cache with 0 additional AI calls
  const second = await generateBlueprintFromBrief({
    idea: 'ứng dụng quản lý bệnh viện thú cưng Happy Paws',
    language: 'Vietnamese',
    aiComplete: fakeAi,
    useAi: true,
  });
  assert.equal(second.cached, true);
  assert.equal(aiInvocations, 1);
  assert.equal(second.blueprint.blueprintHash, first.blueprint.blueprintHash);

  // Hash sensitivity check
  const mutated = normalizeBlueprint({ ...first.blueprint, appName: 'Renamed Vet Clinic' });
  assert.notEqual(computeBlueprintHash(mutated), first.blueprint.blueprintHash);

  // Persist round-trip
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-save-'));
  try {
    await saveBlueprintToDir(tmpDir, first.blueprint);
    const loaded = await readBlueprintFromDir(tmpDir);
    assert.equal(loaded.blueprintHash, first.blueprint.blueprintHash);
    const enSummary = summarizeBlueprintForUser(loaded, 'English');
    assert.ok(enSummary.headline.startsWith('Blueprint:'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
