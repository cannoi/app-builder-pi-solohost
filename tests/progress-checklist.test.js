import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {
  createBugFixPlan,
  startOrchestratorStep,
  completeOrchestratorStep,
  failOrchestratorStep,
  inferCurrentAction,
} from '../src/agent/orchestrator.js';
import { PRIMARY_LOCALES } from '../src/ai/language.js';

function createFakeDom(storageMap = {}) {
  const store = { ...storageMap };
  function makeEl(tag) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      dataset: {},
      attributes: {},
      children: [],
      listeners: {},
      hidden: false,
      style: {},
      isConnected: true,
      _text: '',
      _html: '',
      checked: false,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      append(...nodes) { for (const n of nodes) if (n) this.children.push(n); },
      appendChild(n) { if (n) this.children.push(n); return n; },
      addEventListener(ev, fn) {
        if (!this.listeners[ev]) this.listeners[ev] = [];
        this.listeners[ev].push(fn);
      },
      click() {
        for (const fn of this.listeners.click || []) fn({ preventDefault() {} });
      },
      querySelector(sel) {
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          const stack = [...this.children];
          while (stack.length) {
            const node = stack.shift();
            if (String(node.className || '').split(/\s+/).includes(cls)) return node;
            if (Array.isArray(node.children)) stack.unshift(...node.children);
          }
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const attrMatch = sel.match(/^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/);
        const stack = [...this.children];
        while (stack.length) {
          const node = stack.shift();
          if (cls && String(node.className || '').split(/\s+/).includes(cls)) out.push(node);
          else if (attrMatch) {
            const val = node.getAttribute(attrMatch[1]);
            if (val != null && (!attrMatch[2] || val === attrMatch[2])) out.push(node);
          }
          if (Array.isArray(node.children)) stack.unshift(...node.children);
        }
        return out;
      },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v ?? ''); },
      get innerHTML() { return this._html; },
      set innerHTML(v) {
        this._html = String(v ?? '');
        if (!v) this.children = [];
      },
    };
    return el;
  }
  const doc = {
    createElement: (t) => makeEl(t),
  };
  const localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
  };
  return { doc, localStorage, store };
}

test('progress-checklist shares one component across Builder & Panel, caps status <=80 chars, and keeps details collapsed unless persisted', async () => {
  const src = await fs.readFile(new URL('../public/progress-checklist.js', import.meta.url), 'utf8');
  const [indexHtml, appJs, panelJs] = await Promise.all([
    fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/ai-panel.js', import.meta.url), 'utf8'),
  ]);

  assert.match(indexHtml, /<script src="\/progress-checklist\.js/);
  assert.doesNotMatch(indexHtml, /<section id="chat"[^>]*aria-live="polite"/);
  assert.match(appJs, /PAFProgressChecklist\.renderChecklistCard/);
  assert.match(panelJs, /PAFProgressChecklist\.renderChecklistCard/);
  assert.doesNotMatch(appJs, /el\.className\s*=\s*`event \$\{status\}`/);

  const { doc, localStorage, store } = createFakeDom();
  const sandbox = {
    window: null,
    document: doc,
    localStorage,
    setTimeout: () => 0,
    clearInterval: () => {},
    setInterval: () => 1,
    navigator: { clipboard: { writeText: async () => {} } },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox);
  const pc = sandbox.PAFProgressChecklist;

  // Plan text filter suppresses BOTH Bug-Fix AND Feature-Upgrade checklist text dumps
  assert.equal(pc.isPlanChecklistText('plan', 'Step-by-step Bug-Fix Plan (Agent Orchestrator) (0/7)\n⏳ 1. Inspect'), true);
  assert.equal(pc.isPlanChecklistText('plan', 'Step-by-step Feature-Upgrade Plan (Agent Orchestrator) (0/7)\n☐ 1. Inspect'), true);
  assert.equal(pc.isPlanChecklistText('plan', 'Kế hoạch nâng cấp từng bước (Agent Orchestrator) (1/7)\n✅ 1. Đọc'), true);
  assert.equal(pc.isPlanChecklistText('ai', 'Regular summary message'), false);

  // Check status phrases across all 9 primary locales are <= 80 chars
  for (const loc of PRIMARY_LOCALES) {
    const table = JSON.parse(await fs.readFile(new URL(`../public/locales/${loc}.json`, import.meta.url), 'utf8'));
    for (const [k, v] of Object.entries(table)) {
      if (k.startsWith('progress.stage.')) {
        assert.ok(v.length <= 80, `${loc} ${k} exceeds 80 chars (${v.length})`);
      }
    }
    const statusLine = pc.shortStatusText({
      currentAction: { phraseKey: 'live_browser_qa' },
      jobStatus: 'running',
      t: (k) => table[k] || k,
    });
    assert.ok(statusLine.length > 0 && statusLine.length <= 80, `${loc} statusLine invalid: ${statusLine}`);
  }

  // Render checklist card: default closed Details, aria-live ONLY on 1-line status, toggle opens Details
  const plan = await createBugFixPlan({ feedback: 'Fix click handler', language: 'English' });
  startOrchestratorStep(plan, 'reproduce_inspect');
  // Starting another step MUST NOT auto-mark reproduce_inspect as done!
  startOrchestratorStep(plan, 'acceptance_criteria');
  assert.equal(plan.steps.find((s) => s.key === 'reproduce_inspect').status, 'running');
  completeOrchestratorStep(plan, 'reproduce_inspect', 'Located toggle handler');
  completeOrchestratorStep(plan, 'live_browser_qa', 'HTTP 200 OK; Chromium missing', { verificationStatus: 'VERIFIED_HTTP' });
  assert.equal(plan.steps.find((s) => s.key === 'live_browser_qa').status, 'partial');
  failOrchestratorStep(plan, 'apply_patch', 'Syntax error at public/app.js:42');
  assert.equal(plan.steps.find((s) => s.key === 'apply_patch').status, 'failed');

  const card = pc.renderChecklistCard({
    plan,
    events: [
      { stage: 'inspect', status: 'running', message: 'Reading public/app.js' },
      { stage: 'plan', status: 'done', message: 'Step-by-step Feature-Upgrade Plan (Agent Orchestrator) (1/7)\n✅ 1. Inspect' },
      { stage: 'patch', status: 'failed', message: 'Syntax error at public/app.js:42' },
    ],
    currentAction: { stepKey: 'apply_patch', phraseKey: 'apply_patch', startedAt: Date.now() - 42000 },
    jobStatus: 'failed',
    error: 'Syntax error at public/app.js:42',
    onAction: () => {},
  });

  const liveEls = card.querySelectorAll('[aria-live="polite"]');
  assert.equal(liveEls.length, 1, 'aria-live="polite" must appear ONLY on the 1-line status element');
  const detailsDrawer = card.querySelector('.paf-cl-details');
  assert.equal(detailsDrawer.hidden, true, 'Details drawer must start closed by default');
  const statusBar = card.querySelector('.paf-cl-status-bar');
  assert.equal(statusBar.getAttribute('aria-expanded'), 'false');

  // Toggle Details open
  statusBar.click();
  assert.equal(card.querySelector('.paf-cl-details').hidden, false);
  assert.equal(card.querySelector('.paf-cl-status-bar').getAttribute('aria-expanded'), 'true');
  // Plan text dump must be filtered out of grouped timeline
  assert.doesNotMatch(
    card.querySelectorAll('.paf-cl-log-line').map((l) => l.textContent).join('\n'),
    /Step-by-step Feature-Upgrade Plan/,
  );

  // Persist Always show details
  pc.writeAlwaysShowDetails(true);
  assert.equal(store[pc.STORAGE_ALWAYS_KEY], '1');
  const reloadedCard = pc.renderChecklistCard({ plan, events: [], jobStatus: 'done' });
  assert.equal(reloadedCard.querySelector('.paf-cl-details').hidden, false);

  // Server inferCurrentAction reconstructs safely
  const inferred = inferCurrentAction({ plan, stage: 'verify', status: 'running', startedAt: 1700000000000 });
  assert.equal(inferred.stepKey, 'acceptance_criteria');
});
