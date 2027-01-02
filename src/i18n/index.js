import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_UI_LOCALES, localeFromLanguage, normalizeUiLocale } from '../ai/language.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MESSAGES_DIR = path.join(__dirname, 'messages');

const catalogs = {};
for (const loc of SUPPORTED_UI_LOCALES) {
  try {
    const raw = fs.readFileSync(path.join(MESSAGES_DIR, `${loc}.json`), 'utf8');
    catalogs[loc] = JSON.parse(raw);
  } catch {
    catalogs[loc] = {};
  }
}

const en = catalogs.en || {};

function resolveCatalogLocale(localeOrLang = 'en') {
  const raw = String(localeOrLang || '').trim();
  if (!raw) return 'en';
  const normalized = normalizeUiLocale(raw);
  if (normalized && catalogs[normalized]) return normalized;
  const fromLang = localeFromLanguage(raw);
  if (fromLang && catalogs[fromLang]) return fromLang;
  return 'en';
}

function format(str, params = {}) {
  return String(str).replace(/\{(\w+)\}/g, (_, k) => (params[k] != null ? String(params[k]) : `{${k}}`));
}

export function t(locale, key, params = {}) {
  const loc = resolveCatalogLocale(locale);
  const table = catalogs[loc] || en;
  const raw = Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : (Object.prototype.hasOwnProperty.call(en, key) ? en[key] : key);
  return format(raw, params);
}

export function catalog(locale = 'en') {
  const loc = resolveCatalogLocale(locale);
  return { ...en, ...(catalogs[loc] || {}) };
}

export function hasKey(key, locale = 'en') {
  const loc = resolveCatalogLocale(locale);
  const table = catalogs[loc] || en;
  return Object.prototype.hasOwnProperty.call(table, key) || Object.prototype.hasOwnProperty.call(en, key);
}

export const locales = Object.keys(catalogs);

export default { t, catalog, hasKey, locales };
