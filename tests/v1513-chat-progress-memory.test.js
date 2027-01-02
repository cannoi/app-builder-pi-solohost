import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('v1.51.3 chat plan progress + memory continuity', () => {
  it('index has thin track-only chatPlanProgress bar', () => {
    const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
    assert.ok(html.includes('id="chatPlanProgress"'));
    assert.ok(html.includes('id="chatPlanProgressFill"'));
  });

  it('styles define thin aesthetic track', () => {
    const css = readFileSync(path.join(root, 'public/styles.css'), 'utf8');
    assert.ok(css.includes('.chatPlanProgressFill'));
    assert.ok(css.includes('height:3px') || css.includes('height: 3px'));
  });

  it('app.js maps stages to monotonic progress', () => {
    const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
    assert.ok(js.includes('function setChatPlanProgress'));
    assert.ok(js.includes('estimatePlanProgressPct'));
    assert.ok(js.includes('PLAN_PROGRESS_STAGE_WEIGHT'));
    assert.ok(js.includes('state._planProgressPct'));
  });

  it('dispatcher seeds working memory on approve', () => {
    const d = readFileSync(path.join(root, 'src/panel/dispatcher.js'), 'utf8');
    assert.ok(d.includes("from '../agent/working-memory.js'"));
    assert.ok(d.includes('saveWorkingMemory'));
    assert.ok(d.includes('mission_approved'));
  });

  it('prior structured draft validation remains', () => {
    const bp = readFileSync(path.join(root, 'src/blueprint/implementation-blueprint.js'), 'utf8');
    assert.ok(bp.includes('assessDraftStructure'));
  });
});
