import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PRIMARY_LOCALES, SECONDARY_LOCALES, SUPPORTED_UI_LOCALES } from '../src/ai/language.js';

const ALL_LOCALES = [...PRIMARY_LOCALES, ...SECONDARY_LOCALES];

test('public/locales has 100% key parity across all 14 locales (Arabic plural forms allowed)', async () => {
  assert.deepEqual(ALL_LOCALES, SUPPORTED_UI_LOCALES);
  const en = JSON.parse(await fs.readFile(path.join(process.cwd(), 'public/locales/en.json'), 'utf8'));
  const enKeys = Object.keys(en).sort();
  assert.ok(enKeys.length >= 180);

  for (const loc of ALL_LOCALES) {
    const tbl = JSON.parse(await fs.readFile(path.join(process.cwd(), 'public/locales', `${loc}.json`), 'utf8'));
    const filtered = Object.keys(tbl)
      .filter((k) => !(loc === 'ar' && /^progress\.stepsPlural\.(zero|two|few|many)$/.test(k)))
      .sort();
    assert.deepEqual(filtered, enKeys, `Client key parity mismatch in ${loc}.json`);
    for (const [k, v] of Object.entries(tbl)) {
      assert.equal(typeof v, 'string', `Non-string value in ${loc}.${k}`);
      assert.ok(v.trim().length > 0, `Empty string in ${loc}.${k}`);
      if (k.startsWith('progress.stage.')) {
        assert.ok(v.length <= 80, `Stage phrase exceeds 80 chars in ${loc}.${k}: ${v.length}`);
      }
    }
  }
});

test('src/i18n/messages has 100% key parity and placeholder parity across all 14 locales', async () => {
  const en = JSON.parse(await fs.readFile(path.join(process.cwd(), 'src/i18n/messages/en.json'), 'utf8'));
  const enKeys = Object.keys(en).sort();
  assert.ok(enKeys.length >= 250);

  const placeholders = (str) => [...String(str).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  for (const loc of ALL_LOCALES) {
    const tbl = JSON.parse(await fs.readFile(path.join(process.cwd(), 'src/i18n/messages', `${loc}.json`), 'utf8'));
    const keys = Object.keys(tbl).sort();
    assert.deepEqual(keys, enKeys, `Server key parity mismatch in ${loc}.json`);
    for (const k of enKeys) {
      assert.ok(String(tbl[k] || '').trim().length > 0, `Empty server translation ${loc}.${k}`);
      if (k.startsWith('progress.stage.')) {
        assert.ok(tbl[k].length <= 80, `Server stage phrase > 80 chars in ${loc}.${k}`);
      }
      if (!k.startsWith('solohost.lint.')) {
        assert.deepEqual(
          placeholders(tbl[k]),
          placeholders(en[k]),
          `Placeholder mismatch for ${loc}.${k}: ${tbl[k]} vs ${en[k]}`,
        );
      }
    }
  }
});
