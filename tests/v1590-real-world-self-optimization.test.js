import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { normalizeProjectKey, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';
import { buildChangeSpec } from '../src/panel/change-spec.js';
import { generateDesignDirection, formatDesignDirectionPrompt } from '../src/design/design-direction.js';
import { PanelPlanner } from '../src/panel/planner.js';

test('v1.59: normalizeProjectKey maps __general__ and general to GENERAL_PROJECT_KEY', () => {
  assert.equal(normalizeProjectKey('__general__'), GENERAL_PROJECT_KEY);
  assert.equal(normalizeProjectKey('general'), GENERAL_PROJECT_KEY);
  assert.equal(normalizeProjectKey('_general'), GENERAL_PROJECT_KEY);
  assert.equal(normalizeProjectKey('new'), GENERAL_PROJECT_KEY);
  assert.equal(normalizeProjectKey('my-real-project'), 'my-real-project');
});

test('v1.59: buildChangeSpec does not hijack greenfield booking app with "light theme" or "font" into purple/calligraphy micro-edits', () => {
  const spec = buildChangeSpec({
    message: 'Build a Pet Grooming & Boarding Studio Booking web app with SQLite backend: manage pets, services, and appointments. Include full CRUD, dashboard, clean sans-serif font, and a calm studio teal & warm sand light theme.',
    language: 'English',
  });
  assert.notEqual(spec.kind, 'theme');
  assert.notEqual(spec.kind, 'font');
  assert.equal(spec.needsClarification, false);
});

test('v1.59: Design System honors pet/garden/booking industries and explicit teal/warm sand tokens', () => {
  const petDir = generateDesignDirection('Pet Grooming & Boarding Studio Booking with calm studio teal and warm sand palette', 'pet-1');
  assert.equal(petDir.industry, 'pet');
  assert.equal(petDir.colors[0], '#0f766e');
  assert.equal(petDir.background, '#f8f4ec');
  const prompt = formatDesignDirectionPrompt(petDir);
  assert.match(prompt, /--bg: #f8f4ec/);
  assert.match(prompt, /--primary: #0f766e/);
  assert.match(prompt, /loading, empty, error, and success states/i);

  const gardenDir = generateDesignDirection('Garden and farm journal with watering schedules and harvest logs', 'garden-1');
  assert.equal(gardenDir.industry, 'garden');
});

test('v1.59: PanelPlanner skips redundant second critic call on clean 6-task greenfield plan and wires verify to all coding leaves', async () => {
  let calls = 0;
  const planner = new PanelPlanner({
    aiComplete: async () => {
      calls += 1;
      return {
        json: {
          title: 'Pet Grooming Booking',
          tasks: [
            { id: 't1', title: 'Setup package & SQLite schema', kind: 'code', risk: 'low', dependsOn: [], spec: { goal: 'Create package.json and src/db.js with pets, services, appointments', targetFiles: ['package.json', 'src/db.js'] } },
            { id: 't2', title: 'Implement pets CRUD API', kind: 'code', risk: 'low', dependsOn: ['t1'], spec: { goal: 'Add GET/POST/PUT/DELETE /api/pets', targetFiles: ['src/server.js'] } },
            { id: 't3', title: 'Implement services CRUD API', kind: 'code', risk: 'low', dependsOn: ['t1'], spec: { goal: 'Add GET/POST/PUT/DELETE /api/services', targetFiles: ['src/server.js'] } },
            { id: 't4', title: 'Implement appointments CRUD API', kind: 'code', risk: 'low', dependsOn: ['t1'], spec: { goal: 'Add GET/POST/PUT/DELETE /api/appointments', targetFiles: ['src/server.js'] } },
            { id: 't5', title: 'Build studio UI', kind: 'code', risk: 'low', dependsOn: ['t1'], spec: { goal: 'Build responsive HTML/CSS/JS UI', targetFiles: ['public/index.html', 'public/app.js', 'public/styles.css'] } },
          ],
        },
        provider: 'openrouter',
        model: 'test-model',
      };
    },
  });
  const plan = await planner.createPlan({
    brief: { goal: 'Build Pet Grooming & Boarding Studio Booking web app with full CRUD for pets, services, and appointments', appType: 'web', entities: ['pets', 'services', 'appointments'] },
    proposal: { id: 'p1', title: 'Full SQLite app' },
    language: 'English',
  });
  assert.equal(calls, 1, `Expected 1 planning call (no redundant critic), got ${calls}`);
  const verifyTask = plan.tasks.find((t) => t.kind === 'verify');
  assert.ok(verifyTask, 'Final verify task must exist');
  for (const leaf of ['t2', 't3', 't4', 't5']) {
    assert.ok(verifyTask.dependsOn.includes(leaf), `verify task must depend on leaf ${leaf}; got ${JSON.stringify(verifyTask.dependsOn)}`);
  }
});

test('v1.59: pipeline skips duplicate TEMPLATE_SELECTION AI call for validated Panel plan and protects AI-written files from Bootstrap Smoke Gate wipeout', async () => {
  const pipeSrc = await fs.readFile(path.join(process.cwd(), 'src/jobs/pipeline.js'), 'utf8');
  assert.match(pipeSrc, /!templateIdOpt && !hasValidatedPanelPlan && \(selection\?\.template \|\| selection\?\.weakCandidate\)/);
  assert.match(pipeSrc, /const canSafeSwapTemplate = Boolean\(bootstrapTemplateId\) \|\| builtFileCount < 2;/);
  assert.match(pipeSrc, /if \(bootFailed && canSafeSwapTemplate\)/);
});

test('v1.59: agent-create preamble provides exact Node runtime version (node:sqlite) and 1-2 file batch rule', async () => {
  const src = await fs.readFile(path.join(process.cwd(), 'src/agent/agent-create.js'), 'utf8');
  assert.match(src, /NODE_SQLITE_HINT/);
  assert.match(src, /do NOT probe process\.version/);
  assert.match(src, /1-2 files max per call to avoid output timeouts/);
});
