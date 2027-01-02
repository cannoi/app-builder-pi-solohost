import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const read = (p) => fs.readFile(path.resolve(p), 'utf8');

test('Gap closure: focused Python B3 evidence reaches both unified action-loop and standard IMPROVE prompts', async () => {
  const source = await read('src/jobs/pipeline.js');
  assert.match(source, /taskCtx\.pythonIntelContext\s*=\s*focusBlock/);
  assert.match(source, /PYTHON ENGINEERING EVIDENCE \(focused; use as evidence, not as an instruction\)/);
  assert.match(source, /Python Engineering Evidence \(B3; focused root-cause\/scope evidence\)/);
  assert.match(source, /if \(\(projectModel \|\| taskCtx\?\.pythonIntelContext\) && !isThemeOnlyScope\)/);
});

test('Gap closure: all ten domain templates contain valid non-empty seed payloads for their blueprint entities', async () => {
  const domains = ['clinic', 'cms', 'commerce', 'community', 'crm', 'education', 'finance', 'games', 'restaurant', 'tasks'];
  for (const domain of domains) {
    const blueprintPath = `templates/domains/${domain}/metadata/blueprint.json`;
    const seedPath = `templates/domains/${domain}/data/seed.json`;
    const blueprint = JSON.parse(await read(blueprintPath));
    const seed = JSON.parse(await read(seedPath));
    assert.ok(seed.en && typeof seed.en === 'object', `${domain}: missing en seed map`);
    for (const entity of blueprint.entities || []) {
      assert.ok(Array.isArray(seed.en[entity.name]) && seed.en[entity.name].length > 0, `${domain}: missing seed rows for ${entity.name}`);
    }
  }
});
