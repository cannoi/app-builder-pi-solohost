import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { domainFeatureHints, professionalUiMetrics } from '../src/templates/first-run-quality.js';
import { selectRealTemplate } from '../src/templates/select-real.js';
import { professionalUiGuard } from '../src/templates/first-run-quality.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const MILK = '/tmp/milk-ana';

test('domain hints for milk tea order app', () => {
  const h = domainFeatureHints('Create a milk-tea shop app with menu and cart');
  assert.ok(h.some((x) => /cart|menu|order/i.test(x)));
  assert.ok(h.some((x) => /API coherence|name,price/i.test(x)));
});

test('bare milk-tea HTML flagged unprofessional', () => {
  const html = `<!DOCTYPE html><html><body><h1>Milk Tea Menu</h1><div id="menu-list">Loading...</div><input id="name"><button>Add</button></body></html>`;
  const m = professionalUiMetrics(html, 'app.post("/api/menu",(req,res)=>{const {id,price}=req.body})');
  assert.ok(m.issues.includes('ui_unprofessional_bare') || m.metrics.minifiedBare);
});

test('std professional template still passes depth', async () => {
  const d = await evaluateProductDepth(path.join(DIR, 'std-business-crm'), { name: 'CRM Starter', idea: 'crm' });
  assert.ok(d.ok, d.summary);
  assert.ok(!d.issues.includes('ui_unprofessional_bare'));
});

test('milk tea product fixture fails professional bar or scores lower', async () => {
  const d = await evaluateProductDepth(MILK, { name: 'Milk Tea Order Manager', idea: 'menu cart' });
  // Should not pass as high-quality first-run professional UI
  assert.ok(!d.ok || d.score < 55 || d.issues.includes('ui_unprofessional_bare') || d.issues.includes('api_ui_field_mismatch'), JSON.stringify(d));
});

test('order idea selects real non-demo template', async () => {
  const sel = await selectRealTemplate(DIR, 'milk tea shop menu and cart orders', { requireNetworkForThin: false });
  assert.ok(sel.templateId);
  assert.ok(!String(sel.templateId).includes('hello'));
});

test('professional generation guard follows the requested language and supports extensible i18n', () => {
  const guard = professionalUiGuard();
  assert.doesNotMatch(guard, /English \+ Vietnamese/i);
  assert.match(guard, /requested locales/i);
  assert.match(guard, /do not hardcode.*language/i);
  assert.match(guard, /same language/i);
  assert.match(guard, /mobile breakpoint/i);
  assert.match(guard, /Do not claim a feature works/i);
});

test('language foundation recognizes arbitrary BCP-47 locales and dictionaries in external UI scripts', () => {
  const html = '<!doctype html><html lang="es-MX"><body><script src="/app.js"></script></body></html>';
  const appJs = "const translations = { 'es-MX': { save: 'Guardar' }, ja: { save: '保存' } };";
  const result = professionalUiMetrics(html, '', '', appJs);
  assert.equal(result.metrics.hasLanguageFoundation, true);
});

test('explicit international app requests fail the local quality gate without an i18n foundation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-i18n-gate-'));
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), '{"name":"international-app"}');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22\n');
  await fs.writeFile(path.join(dir, 'public', 'index.html'), `<!doctype html><html lang="es"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><header>International Store</header><main class="grid"><h1>Welcome to the international shop</h1><p>Browse products, manage your orders, and contact our helpful support team today.</p><form><label for="email">Email address</label><input id="email"><button>Save</button></form></main></body></html>`);
  await fs.writeFile(path.join(dir, 'public', 'style.css'), '.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem;padding:2rem}header{font-size:1.4rem;padding:1rem}@media(max-width:600px){.grid{display:block;padding:1rem}}');
  const result = await evaluateProductDepth(dir, { name: 'International Shop', idea: 'Build a multilingual international shop' });
  assert.ok(result.issues.includes('ui_missing_i18n_foundation'), JSON.stringify(result));
  assert.equal(result.ok, false);
});
