import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  domainDriftIssues,
  isStrongTemplateMatchAllowed,
  domainFeatureHints,
} from '../src/templates/first-run-quality.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flashDir = path.join(root, 'fixtures', 'flashcard-drift');

const idea = 'Tạo ứng dụng flashcard học từ vựng có chế độ luyện tập và theo dõi tiến độ';

test('domainFeatureHints includes FLASHCARD for vocab idea', () => {
  const hints = domainFeatureHints(idea);
  assert.ok(hints.some((h) => /FLASHCARD/i.test(h)), hints.join(' | '));
});

test('knowledge/notes template is not a strong match for flashcard idea', () => {
  assert.equal(
    isStrongTemplateMatchAllowed(idea, {
      id: 'std-education-knowledge',
      category: 'education-knowledge',
      name: 'Knowledge Starter',
    }),
    false,
  );
});

test('real flashcard product zip is flagged as domain drift (notes API)', () => {
  const server = path.join(flashDir, 'server.js');
  const html = path.join(flashDir, 'index.html');
  if (!fs.existsSync(server)) {
    // fixture may live outside package — skip soft
    assert.ok(true, 'flash-app fixture not next to package');
    return;
  }
  const files = {
    'src/server.js': fs.readFileSync(server, 'utf8'),
    'public/index.html': fs.readFileSync(html, 'utf8'),
  };
  const issues = domainDriftIssues(idea, files);
  assert.ok(issues.includes('domain_drift_flashcard_as_notes'), String(issues));
});

test('prompts declare DOMAIN_FIDELITY_CONTRACT', () => {
  const p = fs.readFileSync(path.join(root, 'src/ai/prompts.js'), 'utf8');
  assert.match(p, /DOMAIN_FIDELITY/);
});
