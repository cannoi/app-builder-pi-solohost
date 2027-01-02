import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DOMAINS = ['clinic', 'cms', 'commerce', 'community', 'crm', 'education', 'finance', 'games', 'restaurant', 'tasks'];

test('restored bilingual domain seeds match every blueprint entity and are actually inserted into SQLite', async () => {
  for (const domain of DOMAINS) {
    const base = path.join(ROOT, 'templates', 'domains', domain);
    const blueprint = JSON.parse(await fs.readFile(path.join(base, 'metadata', 'blueprint.json'), 'utf8'));
    const seed = JSON.parse(await fs.readFile(path.join(base, 'data', 'seed.json'), 'utf8'));
    for (const lang of ['en', 'vi']) {
      assert.ok(seed[lang] && typeof seed[lang] === 'object', `${domain}: missing ${lang} map`);
      for (const entity of blueprint.entities || []) {
        assert.ok(Array.isArray(seed[lang][entity.name]) && seed[lang][entity.name].length > 0, `${domain}/${lang}: missing ${entity.name}`);
        const allowed = new Set((entity.fields || []).map((field) => field.name));
        for (const row of seed[lang][entity.name]) {
          assert.deepEqual(Object.keys(row).filter((key) => !allowed.has(key)), [], `${domain}/${entity.name}: seed has fields outside blueprint`);
        }
      }
    }

    const { createAppServer } = await import(path.join(base, 'src', 'server.js'));
    const previousLang = process.env.DEFAULT_LANG;
    try {
      for (const lang of ['en', 'vi']) {
        process.env.DEFAULT_LANG = lang;
        const tempData = await fs.mkdtemp(path.join(os.tmpdir(), `builder-seed-${domain}-${lang}-`));
        const { server, repo } = createAppServer({ dataDir: tempData });
        try {
          for (const entity of blueprint.entities || []) {
            const result = repo.listRecords(entity.name);
            assert.ok(result.items.length > 0, `${domain}/${lang}: ${entity.name} was not seeded into SQLite`);
          }
          const firstEntity = blueprint.entities?.[0]?.name;
          const firstField = blueprint.entities?.[0]?.fields?.[0]?.name;
          const firstRow = firstEntity ? repo.listRecords(firstEntity).items[0] : null;
          assert.ok(repo.listRecords(firstEntity).items.some((row) => String(row?.[firstField] || '') === String(seed[lang][firstEntity][0][firstField] || '')), `${domain}/${lang}: runtime did not use the selected language seed`);
        } finally {
          await new Promise((resolve) => server.close(resolve));
          repo.close();
          await fs.rm(tempData, { recursive: true, force: true });
        }
      }
    } finally {
      if (previousLang === undefined) delete process.env.DEFAULT_LANG;
      else process.env.DEFAULT_LANG = previousLang;
    }
  }
});

test('root .env.example is present, has operational defaults, and contains no populated credentials', async () => {
  const content = await fs.readFile(path.join(ROOT, '.env.example'), 'utf8');
  assert.ok(content.length >= 300);
  assert.match(content, /^HOST=0\.0\.0\.0$/m);
  assert.match(content, /^PORT=8080$/m);
  assert.match(content, /^BUILDER_SANDBOX_MODE=auto$/m);
  for (const key of ['GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'GITHUB_TOKEN', 'BUILDER_ACCESS_PASSWORD', 'BUILDER_SESSION_SECRET']) {
    assert.match(content, new RegExp(`^${key}=$`, 'm'), `${key} must be blank in the example file`);
  }
});
