/**
 * Product lifecycle, score, independent QA, runtime probe (v1.24.3)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { evaluateProductAcceptance, deriveLifecycle, PRODUCT_LIFECYCLE } from '../src/quality/product-lifecycle.js';
import { inferRequirementsFromIdea, traceRequirementsAgainstSource, mergeBlueprintRequirements, PRIORITY } from '../src/quality/traceability.js';
import { computeProductQualityScore } from '../src/quality/product-score.js';
import { runIndependentProductQa } from '../src/quality/independent-qa.js';
import { probeRuntime } from '../src/quality/runtime-probe.js';
import { formatProductQaReport } from '../src/quality/format-report.js';

test('lifecycle lists 10 product states and separates build from accept', () => {
  assert.equal(PRODUCT_LIFECYCLE.length, 10);
  assert.ok(PRODUCT_LIFECYCLE.includes('BUILD_SUCCESS'));
  assert.ok(PRODUCT_LIFECYCLE.includes('PRODUCT_ACCEPTED'));
  const snap = deriveLifecycle({ codeGenerated: true, buildOk: true });
  assert.equal(snap.buildSuccess, true);
  assert.equal(snap.productAccepted, false);
  assert.equal(snap.finishedProduct, false);
});

test('acceptance refuses NOT_TESTED runtime', () => {
  const r = evaluateProductAcceptance({
    depthOk: true,
    demoShell: false,
    coreRequirementsCovered: true,
    runtimeValidated: null,
    solohostOk: true,
  });
  assert.equal(r.accepted, false);
  assert.ok(r.failed.includes('runtime_not_tested'));
});

test('high score cannot override demo shell', () => {
  const s = computeProductQualityScore(
    { business: 90, backend: 90, frontend: 90, security: 90, reliability: 90, solohost: 100 },
    { demoShell: true, coreFailed: 0, criticalSecurity: 0, depthOk: true },
  );
  assert.ok(s.effectiveScore <= 49);
  assert.equal(s.level.id, 'INCOMPLETE_DEMO');
  assert.equal(s.mayClaimFinishedProduct, false);
});

test('commerce idea gets core order/persist requirements', () => {
  const m = inferRequirementsFromIdea('Create a milk-tea shop app with menu and cart');
  assert.equal(m.domain, 'commerce');
  const ids = m.requirements.map((r) => r.id);
  assert.ok(ids.includes('REQ-MENU-001'));
  assert.ok(ids.includes('REQ-ORDER-001'));
  assert.ok(ids.includes('REQ-DATA-001'));
});

test('trace marks memory-only shop as failed persist requirement', () => {
  const m = inferRequirementsFromIdea('milk tea shop with cart');
  const trace = traceRequirementsAgainstSource(m, {
    server: 'const menu = [{name:"Pearl Milk Tea"}]; const cart = [];\npathname === "/api/menu"',
    html: '<button>Cart</button>',
    meta: { originalTemplateUntouched: true },
  });
  const data = trace.rows.find((r) => r.id === 'REQ-DATA-001');
  assert.ok(data);
  assert.equal(data.status, 'FAILED');
});

test('independent QA rejects boba-like shell', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ind-qa-'));
  const files = {
    'package.json': JSON.stringify({ name: 'std-ecommerce-marketplace', type: 'module', scripts: { start: 'node src/server.js' } }),
    'Dockerfile': 'FROM node:22-alpine\nCMD ["node","src/server.js"]\n',
    'docker-compose.yml': 'services:\n  app:\n    image: x\n',
    'config_options.yml': 'title: Shop\nfields: []\n',
    '.builder-template.json': JSON.stringify({
      originalTemplateUntouched: true,
      templateId: 'std-ecommerce-marketplace',
      idea: 'Create a milk-tea shop app with menu and cart',
    }),
    'src/server.js': `const menu=[{name:'Pearl Milk Tea'},{name:'Taro Milk Tea'}]; const cart=[]; const items=[];
import http from 'node:http';
http.createServer((req,res)=>{
  if((req.url||'').includes('health')) return res.end(JSON.stringify({ok:true}));
  if((req.url||'').includes('/api/menu')) return res.end(JSON.stringify({menu}));
  res.end('ok');
}).listen(8080);`,
    'public/index.html': `<!doctype html><html><head><meta name="viewport" content="width=device-width">
<style>@media(max-width:600px){body{padding:0}}button{min-height:44px}</style>
</head><body><h1>Shop</h1><form aria-label="x"><label>Name<input name="n"></label><button>Save</button></form>
<script>fetch('/api/menu')</script></body></html>`,
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body);
  }
  const qa = await runIndependentProductQa(dir, {
    idea: 'Create a milk-tea shop app with menu and cart',
    name: 'BobaCart',
    runtimeOk: null,
  });
  assert.equal(qa.acceptance.accepted, false);
  assert.equal(qa.demoShell, true);
  assert.ok(qa.score.effectiveScore <= 49);
  assert.notEqual(qa.lifecycle.current, 'PRODUCT_ACCEPTED');
});

test('mergeBlueprintRequirements adds MUST as CORE_REQUIRED', () => {
  const base = inferRequirementsFromIdea('simple notes app');
  const merged = mergeBlueprintRequirements(base, {
    acceptance: [
      { level: 'MUST', description: 'Notes persist after refresh' },
      { level: 'SHOULD', description: 'Pretty colors' },
    ],
  });
  assert.ok(merged.requirements.some((r) => r.fromBlueprint && r.priority === PRIORITY.CORE_REQUIRED));
  assert.ok(merged.coreCount >= base.coreCount);
});

test('probeRuntime health on minimal server', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'probe-'));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'probe-app', type: 'module', scripts: { start: 'node src/server.js' } }));
  await fs.writeFile(path.join(dir, 'src/server.js'), `import http from 'node:http';
http.createServer((req,res)=>{
  if((req.url||'').startsWith('/health')) {
    res.writeHead(200,{'Content-Type':'application/json'});
    return res.end(JSON.stringify({ok:true}));
  }
  res.writeHead(404); res.end();
}).listen(Number(process.env.PORT||8080), process.env.HOST||'127.0.0.1');
`);
  const r = await probeRuntime(dir, { timeoutMs: 8000 });
  assert.equal(r.status, 'PASSED', r.summary);
  assert.equal(r.ok, true);
});

test('formatProductQaReport bilingual for demo shell', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fmt-qa-'));
  const files = {
    'package.json': JSON.stringify({ name: 'std-ecommerce-marketplace', type: 'module', scripts: { start: 'node src/server.js' } }),
    'Dockerfile': 'FROM node:22-alpine\nCMD ["node","src/server.js"]\n',
    'docker-compose.yml': 'services:\n  app:\n    image: x\n',
    'config_options.yml': 'title: x\nfields: []\n',
    '.builder-template.json': JSON.stringify({ originalTemplateUntouched: true, idea: 'milk tea shop cart' }),
    'src/server.js': `import http from 'node:http';
const menu=[{name:'Pearl Milk Tea'},{name:'Taro Milk Tea'}]; const cart=[]; const items=[];
http.createServer((req,res)=>{
  if((req.url||'').includes('health')) { res.writeHead(200,{'Content-Type':'application/json'}); return res.end(JSON.stringify({ok:true})); }
  res.end('ok');
}).listen(Number(process.env.PORT||8080),'127.0.0.1');
`,
    'public/index.html': '<html><head><meta name="viewport" content="width=device-width"><style>@media(max-width:600px){body{}}button{min-height:44px}</style></head><body><form aria-label="f"><label>n<input name="n"></label><button>Save</button></form></body></html>',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body);
  }
  const qa = await runIndependentProductQa(dir, { idea: 'milk tea shop with cart', runProbe: true });
  const en = formatProductQaReport(qa, { language: 'en' });
  const vi = formatProductQaReport(qa, { language: 'vi' });
  assert.ok(/NOT PASSED|Demo|shell/i.test(en), en);
  assert.ok(/CHƯA ĐẠT|demo|shell|Nghiệm thu/i.test(vi), vi);
  assert.equal(qa.acceptance.accepted, false);
  assert.ok(qa.runtimeProbe);
});

test('qa.* keys exist in all 14 UI locales', async () => {
  const { t, locales } = await import('../src/i18n/index.js');
  const { SUPPORTED_UI_LOCALES } = await import('../src/ai/language.js');
  assert.equal(SUPPORTED_UI_LOCALES.length, 14);
  const required = [
    'qa.product.passed', 'qa.product.failed', 'qa.product.lifecycle',
    'qa.product.demo_shell', 'qa.product.next', 'qa.level.INCOMPLETE_DEMO',
  ];
  for (const loc of SUPPORTED_UI_LOCALES) {
    for (const key of required) {
      const val = t(loc, key, { score: 1, level: 'x', lifecycle: 'y' });
      assert.ok(val && val !== key, `missing ${key} in ${loc}`);
    }
  }
});

test('formatProductQaReport localizes for vi and ar', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fmt14-'));
  const files = {
    'package.json': JSON.stringify({ name: 'std-ecommerce-marketplace', type: 'module', scripts: { start: 'node src/server.js' } }),
    'Dockerfile': 'FROM node:22-alpine\nCMD ["node","src/server.js"]\n',
    'docker-compose.yml': 'services:\n  app:\n    image: x\n',
    'config_options.yml': 'title: x\nfields: []\n',
    '.builder-template.json': JSON.stringify({ originalTemplateUntouched: true, idea: 'milk tea shop cart' }),
    'src/server.js': 'import http from "node:http"; const menu=[{name:"Pearl Milk Tea"},{name:"Taro Milk Tea"}]; const cart=[]; const items=[]; http.createServer((req,res)=>{ if((req.url||"").includes("health")) { res.writeHead(200,{"Content-Type":"application/json"}); return res.end(JSON.stringify({ok:true})); } res.end("ok"); }).listen(Number(process.env.PORT||8080),"127.0.0.1");',
    'public/index.html': '<html><head><meta name="viewport" content="width=device-width"><style>@media(max-width:600px){body{}}button{min-height:44px}</style></head><body><form aria-label="f"><label>n<input name="n"></label><button>Save</button></form></body></html>',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body);
  }
  const qa = await runIndependentProductQa(dir, { idea: 'milk tea shop with cart', runProbe: false });
  const vi = formatProductQaReport(qa, { language: 'vi' });
  const ar = formatProductQaReport(qa, { language: 'ar' });
  const zh = formatProductQaReport(qa, { language: 'zh' });
  assert.ok(/CHƯA ĐẠT|Nghiệm thu/i.test(vi), vi);
  assert.ok(/قبول المنتج|غير ناجح/.test(ar), ar);
  assert.ok(/产品验收|未通过/.test(zh), zh);
});
