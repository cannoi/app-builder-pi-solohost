import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { readTemplateCatalog } from '../src/templates/library.js';
import { isQaQualifiedTemplate, selectDomainPackForBlueprint } from '../src/templates/select-real.js';
import { buildDeterministicBlueprint } from '../src/blueprint/generate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATES_DIR = path.join(ROOT, 'templates');
const EXPECTED_CRUD_DOMAINS = ['crm', 'commerce', 'clinic', 'education', 'restaurant', 'tasks', 'cms', 'finance', 'community', 'games'];
const EXPECTED_ALL_DOMAINS = [...EXPECTED_CRUD_DOMAINS, 'games-arcade'];

test('template catalog indexes all 11 verified domain packs and marks std-* deprecated', async () => {
  const catalog = await readTemplateCatalog(TEMPLATES_DIR);
  const domainPacks = catalog.filter((t) => t.domainPack);
  assert.equal(domainPacks.length, 11, `Expected 11 domain packs, found: ${domainPacks.map((d) => d.id).join(', ')}`);

  for (const dom of EXPECTED_ALL_DOMAINS) {
    const entry = domainPacks.find((t) => t.domain === dom || t.id === `domain-${dom}`);
    assert.ok(entry, `Missing domain pack for ${dom}`);
    assert.equal(entry.instantiable, true);
    assert.equal(isQaQualifiedTemplate(entry), true, `Domain pack ${entry.id} failed QA threshold`);
  }

  const stdItems = catalog.filter((t) => String(t.id).startsWith('std-'));
  assert.ok(stdItems.length > 0);
  for (const s of stdItems) {
    assert.equal(s.deprecated, true, `${s.id} should be marked deprecated`);
    assert.equal(s.instantiable, true, `${s.id} remains instantiable for backward compat`);
  }
});

test('selectDomainPackForBlueprint selects QA-qualified domain pack and rejects failed/unknown ones', async () => {
  const clinicBp = buildDeterministicBlueprint({ idea: 'Pet clinic management', language: 'English' });
  const matched = await selectDomainPackForBlueprint(TEMPLATES_DIR, clinicBp);
  assert.equal(matched.qaQualified, true);
  assert.equal(matched.fallbackToCore, false);
  assert.equal(matched.templateId, 'domain-clinic');

  const unknownRes = await selectDomainPackForBlueprint(TEMPLATES_DIR, { industry: 'unknown_spacecraft', domainPackId: 'domain-unknown' });
  assert.equal(unknownRes.qaQualified, false);
  assert.equal(unknownRes.fallbackToCore, true);
  assert.equal(unknownRes.templateId, null);
});

test('all 10 CRUD templates/domains/* ship complete artifacts, seeds, and respond HTTP 200 on health & UI', async () => {
  for (const dom of EXPECTED_CRUD_DOMAINS) {
    const domDir = path.join(TEMPLATES_DIR, 'domains', dom);
    for (const rel of ['blueprint.json', 'metadata/blueprint.json', 'Dockerfile', 'docker-compose.yml', 'config_options.yml', 'data/seed.json', 'template.json', 'src/server.js']) {
      await fs.access(path.join(domDir, rel));
    }
    const seed = JSON.parse(await fs.readFile(path.join(domDir, 'data', 'seed.json'), 'utf8'));
    assert.ok(seed.en && seed.vi, `${dom} seed.json missing en/vi localized data`);

    // Quick in-process server boot + /health + / + /api/meta verify
    const { createAppServer } = await import(path.join(domDir, 'src', 'server.js'));
    const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), `dom-${dom}-`));
    const { server, repo } = createAppServer({ dataDir: tmpData });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const get = (p) => new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}${p}`, (res) => {
          const c = [];
          res.on('data', (d) => c.push(d));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString('utf8') }));
        }).on('error', reject);
      });
      const h = await get('/health');
      assert.equal(h.status, 200);
      const r = await get('/ready');
      assert.equal(r.status, 200);
      assert.match(r.text, /"db":"ready"/);
      const html = await get('/');
      assert.equal(html.status, 200);
      assert.match(html.text, /<nav|app-sidebar|app-shell/i);
    } finally {
      await new Promise((r) => server.close(r));
      repo.close();
      await fs.rm(tmpData, { recursive: true, force: true });
    }
  }
});
