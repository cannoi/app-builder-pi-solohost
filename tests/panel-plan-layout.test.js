import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('AI Panel Plan tab reserves fixed header/tabs and scrolls only inside its body', async () => {
  const css = await fs.readFile(new URL('../public/ai-panel.css', import.meta.url), 'utf8');
  const js = await fs.readFile(new URL('../public/ai-panel.js', import.meta.url), 'utf8');

  assert.match(css, /\.panel\.ai-panel\s*\{[\s\S]*?height:\s*min\(84vh,\s*680px\)/);
  assert.match(css, /\.panel\.ai-panel\s*>\s*\.panel-tabs[\s\S]*?flex:\s*0\s+0\s+auto/);
  assert.match(css, /\.panel\.ai-panel\s*>\s*\.tab-pane[\s\S]*?min-height:\s*0/);
  assert.match(css, /\.panel\.ai-panel\s*>\s*\.tab-pane\s*>\s*\.panel-body[\s\S]*?overflow-y:\s*auto/);
  assert.match(js, /function missionDiagnosisPending\(mission\)/);
  assert.match(js, /panel\.plan\.errorDiagnosing/);
  assert.match(js, /plan-event-guidance/);
});

test('Upgrade apply and replan contain rollback and bounded recovery guards', async () => {
  const engine = await fs.readFile(new URL('../src/upgrade/engine.js', import.meta.url), 'utf8');
  const pipeline = await fs.readFile(new URL('../src/jobs/pipeline.js', import.meta.url), 'utf8');

  assert.match(engine, /Upgrade rolled back: unexpected files changed/);
  assert.match(engine, /await snapshots\.restore\(project,\s*checkpoint\.id\)/);
  assert.match(engine, /UPGRADE_PATCH_ROLLBACK/);
  assert.match(pipeline, /UPGRADE_TARGETED_VERIFY_FAILED/);
  assert.match(pipeline, /Replanning from fresh evidence/);
  assert.match(pipeline, /replanCount\s*<\s*2/);
  assert.match(pipeline, /UPGRADE_VERIFY_REPLANS_EXHAUSTED/);
});
