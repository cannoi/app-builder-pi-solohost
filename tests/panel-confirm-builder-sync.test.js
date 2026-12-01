import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('Panel confirmation keeps mission state and dispatches Builder project/job sync', async () => {
  const panel = await fs.readFile(new URL('../public/ai-panel.js', import.meta.url), 'utf8');
  const builder = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');

  assert.match(panel, /if \(out\.mission\)/);
  assert.match(panel, /syncBuilderMission\(out\.mission\)/);
  assert.match(panel, /err\.body\?\.needsConfirmation/);
  assert.match(panel, /paf-panel-mission/);

  assert.match(builder, /window\.addEventListener\('paf-panel-mission'/);
  assert.match(builder, /openProject\(projectId, false\)/);
  assert.match(builder, /watch\(jobId\)/);
});
