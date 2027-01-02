import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { mountPlanView } from '../public/plan-view.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';

test('v1.44.2 — mobile preview header wraps cleanly without clipping and uses segmented Mobile/Desktop switch', async () => {
  const html = await fs.readFile('public/index.html', 'utf8');
  const css = await fs.readFile('public/styles.css', 'utf8');
  const js = await fs.readFile('public/app.js', 'utf8');

  assert.match(html, /class="previewViewportSwitch"[^>]*role="group"/);
  assert.match(html, /id="previewModeMobileBtn"/);
  assert.match(html, /id="previewModeDesktopBtn"/);
  assert.match(html, /id="previewFrameStage"/);

  // Mobile preview header wraps onto 2 clean rows instead of nowrap clipping
  const mobileBlockIdx = css.lastIndexOf('.workspaceGrid.mobile-preview-open .previewPane:not([hidden]) .previewHead');
  assert.ok(mobileBlockIdx > 0);
  const mobileBlock = css.slice(mobileBlockIdx, mobileBlockIdx + 700);
  assert.match(mobileBlock, /flex-wrap:\s*wrap\s*!important/);
  assert.doesNotMatch(mobileBlock, /flex-wrap:\s*nowrap/);
  assert.match(css, /mobile-preview-open[\s\S]*?\.previewViewportSwitch[\s\S]*?grid-template-columns:\s*1fr 1fr/);
  assert.match(css, /mobile-preview-open[\s\S]*?#previewInspectBtn/);

  // v1.46.0: Real 1280px desktop viewport at 100% scale with 2D scrolling (no thumbnail scale)
  assert.match(js, /const DESKTOP_W = 1280;/);
  assert.match(js, /previewFrame\.style\.width = `\$\{DESKTOP_W\}px`;/);
  assert.match(js, /previewFrame\.style\.minWidth = `\$\{DESKTOP_W\}px`;/);
  assert.doesNotMatch(js, /previewFrame\.style\.transform = `scale\(/);
  assert.match(js, /ResizeObserver/);
  // No stale hardcoded 'Live · Desktop'
  assert.doesNotMatch(js, /Live · Desktop/);
});

test('v1.44.2 — embeddedPlanHost retired cleanly inside #chat in favor of chat Plan cards (v1.46.0)', async () => {
  const html = await fs.readFile('public/index.html', 'utf8');
  const css = await fs.readFile('public/styles.css', 'utf8');
  const js = await fs.readFile('public/app.js', 'utf8');

  assert.match(html, /<section id="chat" class="chat">\s*<div id="embeddedPlanHost" class="embeddedPlanHost"[^>]*hidden/);
  const hostRuleIdx = css.indexOf('.embeddedPlanHost {');
  assert.ok(hostRuleIdx > 0);
  const hostRule = css.slice(hostRuleIdx, hostRuleIdx + 200);
  assert.match(hostRule, /display:\s*none\s*!important/);
  assert.match(js, /Embedded Plan host retired/);
});

test('v1.44.2 — CSS brace balance check', async () => {
  const css = await fs.readFile('public/styles.css', 'utf8');
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, 'Unmatched closing brace in public/styles.css');
  }
  assert.equal(depth, 0, 'Unbalanced braces in public/styles.css');
});

test('v1.44.2 — Auto ON/OFF toggle renders clearly and PanelDispatcher.setAutoRun persists usage.autoRun', async () => {
  const mkContainer = () => ({
    hidden: true,
    innerHTML: '',
    querySelectorAll: () => [],
    querySelector: () => ({ ok: true }),
  });

  const cOff = mkContainer();
  mountPlanView(cOff, { mission: { id: 'm1', status: 'running', title: 'Test', autoRun: false, tasks: [] } });
  assert.match(cOff.innerHTML, /class="pvAutoToggle"/);
  assert.doesNotMatch(cOff.innerHTML, /pvAutoToggle is-on/);
  assert.match(cOff.innerHTML, /aria-pressed="false"/);
  assert.match(cOff.innerHTML, /Auto: OFF/);

  const cOn = mkContainer();
  mountPlanView(cOn, { mission: { id: 'm1', status: 'running', title: 'Test', usage: { autoRun: true }, tasks: [] } });
  assert.match(cOn.innerHTML, /class="pvAutoToggle is-on"/);
  assert.match(cOn.innerHTML, /aria-pressed="true"/);
  assert.match(cOn.innerHTML, /Auto: ON/);

  // Real dispatcher setAutoRun test with mock store & memory
  let missionState = { id: 'm-auto-1', projectId: 'proj-1', status: 'draft', usage: { aiCalls: 0 } };
  let wsAutonomy = 'balanced';
  const events = [];
  const store = {
    getMission: (id) => (id === missionState.id ? { ...missionState, usage: { ...missionState.usage } } : null),
    updateMission: (_id, patch) => {
      missionState = { ...missionState, ...patch, usage: { ...missionState.usage, ...(patch.usage || {}) } };
      return missionState;
    },
    recordEvent: (_m, _t, kind, msg, meta) => events.push({ kind, msg, meta }),
  };
  const memory = {
    updateWorkspace: (_k, patch) => {
      if (patch.autonomyLevel) wsAutonomy = patch.autonomyLevel;
    },
  };
  const dispatcher = new PanelDispatcher({ store, memory });

  const afterOn = await dispatcher.setAutoRun('m-auto-1', { enabled: true });
  assert.equal(afterOn.usage.autoRun, true);
  assert.equal(wsAutonomy, 'auto');
  assert.equal(events[0].kind, 'auto_enabled');

  const afterOff = await dispatcher.setAutoRun('m-auto-1', { enabled: false });
  assert.equal(afterOff.usage.autoRun, false);
  assert.equal(wsAutonomy, 'balanced');
  assert.equal(events[1].kind, 'auto_disabled');

  const routes = await fs.readFile('src/panel/routes.js', 'utf8');
  assert.match(routes, /\/api\/panel\/missions\/:id\/auto/);
  const apiRoutes = await fs.readFile('src/api/routes.js', 'utf8');
  assert.match(apiRoutes, /const autoRun = parseBoolFlag\(req\.body\?\.autoRun\);/);
});

test('v1.44.2 — all 14 locale files contain Auto ON/OFF keys', async () => {
  const keys = ['plan.autoOn', 'plan.autoOff', 'plan.autoOnHint', 'plan.autoOffHint'];
  const files = (await fs.readdir('public/locales')).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14);
  for (const f of files) {
    const json = JSON.parse(await fs.readFile(path.join('public/locales', f), 'utf8'));
    for (const k of keys) {
      assert.ok(typeof json[k] === 'string' && json[k].trim().length > 0, `${f} missing ${k}`);
    }
  }
});
