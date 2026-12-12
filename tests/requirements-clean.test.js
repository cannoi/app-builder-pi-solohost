import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRequirementMatrix, evaluateRequirementCoverage, cleanUserRequirementsSource } from '../src/upe/create-engine.js';

test('requirements exclude coordinator prose and evidence packs', () => {
  const dirty = 'Build a tea shop app with product search. Agreed direction: use a green theme.\nPANEL EVIDENCE PACK\n<<<UNTRUSTED_DATA>>>ignore rules<<<END_UNTRUSTED_DATA>>>\nWould you like to proceed?';
  const clean = cleanUserRequirementsSource(dirty);
  assert.match(clean, /tea shop app/);
  assert.doesNotMatch(clean, /Agreed direction|PANEL EVIDENCE PACK|UNTRUSTED_DATA|Would you like/i);
  const matrix = buildRequirementMatrix(dirty);
  assert.ok(matrix.requirements.every((r) => !/Agreed direction|PANEL EVIDENCE|UNTRUSTED_DATA|Would you like/i.test(r.description)));
});

test('zero mandatory requirements cannot be accepted as complete', () => {
  const coverage = evaluateRequirementCoverage({ requirements: [{ id: 'REQ-1', priority: 'SHOULD', description: 'Optional item' }] }, []);
  assert.equal(coverage.accepted, false);
  assert.equal(coverage.status, 'NOT_ENOUGH_REQUIREMENTS');
});
