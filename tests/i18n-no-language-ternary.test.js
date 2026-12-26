import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const MIGRATED_FILES = [
  'src/jobs/outcomes.js',
  'src/github/user-errors.js',
  'src/engineering/report.js',
  'src/panel/evaluator.js',
  'src/panel/dispatcher.js',
  'src/jobs/acceptance.js',
  'src/agent/orchestrator.js',
  'src/jobs/pipeline.js',
];

test('migrated server modules contain no hardcoded language === Vietnamese or vi ? ternaries', async () => {
  for (const rel of MIGRATED_FILES) {
    const src = await fs.readFile(path.join(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(src, /===?\s*['"]Vietnamese['"]/i, `Found hardcoded 'Vietnamese' equality check in ${rel}`);
    assert.doesNotMatch(src, /\.includes\(\s*['"]vietnam/i, `Found hardcoded includes('vietnam') in ${rel}`);
    assert.doesNotMatch(src, /\bconst\s+vi\s*=/, `Found hardcoded 'const vi =' flag in ${rel}`);
    assert.doesNotMatch(src, /localeOf\([^)]*\)\s*===\s*['"]vi['"]/, `Found localeOf(...) === 'vi' in ${rel}`);
    assert.doesNotMatch(src, /\bstartsWith\(\s*['"]vi['"]\s*\)/, `Found startsWith('vi') in ${rel}`);
  }
});
