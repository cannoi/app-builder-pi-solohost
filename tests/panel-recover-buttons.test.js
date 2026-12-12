import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('recovery UI offers a repair action in supported languages and explains bounded retries', async () => {
  const ui = await fs.readFile(new URL('../public/ai-panel.js', import.meta.url), 'utf8');
  const i18nEn = await fs.readFile(new URL('../public/locales/en.json', import.meta.url), 'utf8');
  const i18nVi = await fs.readFile(new URL('../public/locales/vi.json', import.meta.url), 'utf8');
  assert.match(ui, /data-mact="resumeGrant"/);
  assert.match(ui, /grantRecovery:\s*true/);
  assert.match(i18nVi, /Tiếp tục sửa/);
  assert.match(i18nEn, /Resume repair/);
  assert.match(i18nVi, /tối đa 3 lần/);
});
