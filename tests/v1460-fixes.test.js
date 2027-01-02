import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { checkHtmlJsIdParity, describeIdParityErrors } from '../src/jobs/syntax-check.js';

test('v1.46.0 — #embeddedPlanHost is retired and Plan cards render directly in chat with controls', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');

  assert.match(html, /styles\.css\?v=1\.(?:4[6-9]|5\d)\.\d+/);
  assert.match(html, /window\.__APP_VERSION__\s*=\s*'1\.(?:4[6-9]|5\d)\.\d+'/);
  assert.match(html, /id="embeddedPlanHost"[^>]*hidden[^>]*display:none!important/);
  assert.match(css, /\.embeddedPlanHost\s*\{[^}]*display:\s*none\s*!important/s);

  // Plan approval card renders in #chat with Approve, Auto, Revise, Cancel
  assert.match(appJs, /function renderPlanApprovalCard\(planData\)/);
  assert.match(appJs, /className = 'msg ai orchPlanCard'/);
  assert.match(appJs, /actions\.appendChild\(approveBtn\)/);
  assert.match(appJs, /actions\.appendChild\(autoBtn\)/);
  assert.match(appJs, /actions\.appendChild\(reviseBtn\)/);
  assert.match(appJs, /actions\.appendChild\(cancelBtn\)/);

  // Live .orch-plan-card has Auto toggle, Pause, and Cancel controls
  assert.match(appJs, /className = 'orchLiveControls'/);
  assert.match(appJs, /data-orch-action']|dataset\.orchAction = 'toggle-auto'/);
  assert.match(appJs, /dataset\.orchAction = 'pause-job'/);
  assert.match(appJs, /dataset\.orchAction = 'cancel-job'/);
});

test('v1.46.0 — Recovery Card merges Resume and Auto-fix into smart Continue + Undo (v1.55.0)', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');

  assert.match(appJs, /function renderRecoveryCard\(opts = \{\}\)/);
  assert.match(appJs, /window\.pafRenderRecoveryCard = renderRecoveryCard;/);
  assert.match(appJs, /className = 'msg ai recoveryCard'/);
  assert.match(appJs, /className = 'recoveryBtn is-primary'/);
  assert.doesNotMatch(appJs, /className = 'recoveryBtn is-fix'/);
  assert.match(appJs, /className = 'recoveryBtn is-undo'/);
  assert.match(appJs, /triggerQuickAiRepair\(/);
  assert.match(appJs, /rollbackLast\(\)/);
  assert.match(appJs, /\/resume/);
  assert.match(appJs, /state\._recoveryShownForJobId/);

  assert.match(css, /\.recoveryCard\s*\{/);
  assert.match(css, /\.recoveryCardActions\s+button\.is-primary/);
  assert.match(css, /\.recoveryCardActions\s+button\.is-fix/);
  assert.match(css, /\.recoveryCardActions\s+button\.is-undo/);
});

test('v1.46.0 — Desktop preview renders real 1280px at 100% scale with 2D scrolling (no thumbnail shrink)', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');

  assert.match(appJs, /const DESKTOP_W = 1280;/);
  assert.match(appJs, /previewFrame\.style\.width = `\$\{DESKTOP_W\}px`;/);
  assert.match(appJs, /previewFrame\.style\.minWidth = `\$\{DESKTOP_W\}px`;/);
  assert.match(appJs, /previewFrame\.style\.transform = '';/);
  assert.doesNotMatch(appJs, /previewFrame\.style\.transform = `scale\(/);

  assert.match(css, /\.previewBody\.is-desktop-viewport[\s\S]*?overflow:\s*auto\s*!important/);
  assert.match(css, /transform:\s*none\s*!important/);
});

test('v1.46.0 — checkHtmlJsIdParity catches severe DOM ID mismatches and allows matching or dynamic IDs', () => {
  // Simulate the exact failure pattern from projects/the-ghi-nho-hoc-tap
  const brokenFiles = [
    {
      path: 'public/index.html',
      content: `<!doctype html><html><body>
        <div id="app"><button id="tab-review">Review</button><button id="tab-manage">Manage</button></div>
      </body></html>`,
    },
    {
      path: 'public/app.js',
      content: `
        document.getElementById('langToggle').addEventListener('click', () => {});
        document.getElementById('btn-add-card').addEventListener('click', () => {});
        document.getElementById('add-card-form').addEventListener('submit', () => {});
        document.getElementById('btn-flip').textContent = 'Flip';
        document.getElementById('btn-correct').textContent = 'OK';
      `,
    },
  ];
  const bad = checkHtmlJsIdParity(brokenFiles);
  assert.equal(bad.ok, false);
  assert.ok(bad.missingIds.length >= 5);
  const desc = describeIdParityErrors(bad);
  assert.equal(typeof desc, 'string');
  assert.match(desc, /DOM ID mismatch/);

  // Clean app with matching static IDs + dynamically created element ID
  const cleanFiles = [
    {
      path: 'public/index.html',
      content: `<!doctype html><html><body>
        <button id="addBtn">Add</button>
        <ul id="list"></ul>
      </body></html>`,
    },
    {
      path: 'public/app.js',
      content: `
        const dyn = document.createElement('div');
        dyn.id = 'toast-banner';
        document.getElementById('addBtn').addEventListener('click', () => {});
        document.getElementById('list').innerHTML = '<li id="item-1">Hi</li>';
        const t = document.getElementById('toast-banner');
        const i = document.getElementById('item-1');
      `,
    },
  ];
  const good = checkHtmlJsIdParity(cleanFiles);
  assert.equal(good.ok, true, JSON.stringify(good));
});

test('v1.46.0 — task-sandbox gate, tighter loop caps, and pipeline runtimeFailed guard are wired', async () => {
  const sandbox = await fs.readFile(path.resolve('src/projects/task-sandbox.js'), 'utf8');
  const agentCreate = await fs.readFile(path.resolve('src/agent/agent-create.js'), 'utf8');
  const pipeline = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');

  assert.match(sandbox, /checkHtmlJsIdParity/);
  assert.match(sandbox, /dom-id-mismatch/);

  assert.match(agentCreate, /maxIterations:\s*5,\s*maxToolCalls:\s*14,\s*maxWrites:\s*10/);
  assert.match(agentCreate, /maxIterations:\s*6,\s*maxToolCalls:\s*20,\s*maxWrites:\s*14/);
  assert.match(agentCreate, /maxIterations:\s*4,\s*maxToolCalls:\s*14,\s*maxWrites:\s*6/);
  assert.match(agentCreate, /maxIterations:\s*6,\s*maxToolCalls:\s*20,\s*maxWrites:\s*8/);

  assert.match(pipeline, /const runtimeFailed =/);
  assert.match(pipeline, /!runtimeFailed/);
});

test('v1.46.0 — all 14 locale files contain recovery and plan control keys', async () => {
  const required = [
    'plan.pause',
    'plan.resume',
    'plan.cancel',
    'recovery.titleFailed',
    'recovery.titleCancelled',
    'recovery.bodySafe',
    'recovery.resume',
    'recovery.autoFix',
    'recovery.undo',
  ];
  const dir = path.resolve('public/locales');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14);
  for (const f of files) {
    const json = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'));
    for (const k of required) {
      assert.ok(typeof json[k] === 'string' && json[k].trim().length > 0, `${f} missing ${k}`);
    }
  }
});
