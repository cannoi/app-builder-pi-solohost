/**
 * Contextual Multilingual AI Domain Classifier (v1.51.0).
 *
 * Strategy:
 *  1. Reuse already-classified domain from cached metadata / session map so repeated checks never re-query AI.
 *  2. Classify domain contextually from the user's original request using the existing AI (JSON response),
 *     supporting Vietnamese and any international user language without keyword-list lock-in.
 *  3. Fall back to deterministic matching ONLY when AI is unavailable/unconfigured, errors, or returns an invalid domain.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { extractJson } from '../utils/validate.js';

export const VALID_DOMAINS = Object.freeze([
  'commerce',
  'education',
  'game',
  'notes',
  'crm',
  'finance',
  'booking',
  'health',
  'media',
  'social',
  'ops',
  'cms',
  'utility',
  'generic',
]);

const VALID_DOMAIN_SET = new Set(VALID_DOMAINS);

const DOMAIN_ALIAS_MAP = new Map([
  ['commerce', 'commerce'],
  ['commerce-fnb', 'commerce'],
  ['commerce-pos', 'commerce'],
  ['shop', 'commerce'],
  ['store', 'commerce'],
  ['ecommerce', 'commerce'],
  ['e-commerce', 'commerce'],
  ['retail', 'commerce'],
  ['restaurant', 'commerce'],
  ['cafe', 'commerce'],
  ['pos', 'commerce'],

  ['education', 'education'],
  ['edu', 'education'],
  ['learning', 'education'],
  ['flashcard', 'education'],
  ['flashcards', 'education'],
  ['study', 'education'],
  ['course', 'education'],
  ['quiz', 'education'],

  ['game', 'game'],
  ['games', 'game'],
  ['gaming', 'game'],
  ['arcade', 'game'],

  ['notes', 'notes'],
  ['note', 'notes'],
  ['productivity', 'notes'],
  ['todo', 'notes'],
  ['task', 'notes'],
  ['tasks', 'notes'],
  ['kanban', 'notes'],

  ['crm', 'crm'],
  ['customer', 'crm'],
  ['customers', 'crm'],
  ['sales', 'crm'],

  ['finance', 'finance'],
  ['budget', 'finance'],
  ['expense', 'finance'],
  ['accounting', 'finance'],
  ['wallet', 'finance'],

  ['booking', 'booking'],
  ['appointment', 'booking'],
  ['appointments', 'booking'],
  ['reservation', 'booking'],
  ['schedule', 'booking'],

  ['health', 'health'],
  ['fitness', 'health'],
  ['medical', 'health'],
  ['wellness', 'health'],

  ['media', 'media'],
  ['portfolio', 'media'],
  ['gallery', 'media'],
  ['music', 'media'],
  ['video', 'media'],
  ['photo', 'media'],

  ['social', 'social'],
  ['community', 'social'],
  ['forum', 'social'],
  ['chat', 'social'],

  ['ops', 'ops'],
  ['monitoring', 'ops'],
  ['ops/monitoring', 'ops'],
  ['devops', 'ops'],

  ['cms', 'cms'],
  ['blog', 'cms'],
  ['content', 'cms'],
  ['content/cms', 'cms'],

  ['utility', 'utility'],
  ['tool', 'utility'],
  ['tools', 'utility'],

  ['generic', 'generic'],
  ['general', 'generic'],
  ['other', 'generic'],
]);

// Cache per AI gateway instance so mock AIs in separate tests stay isolated while live calls are deduplicated.
const AI_INSTANCE_CACHE = new WeakMap();
const GLOBAL_DOMAIN_CACHE = new Map();
const MAX_CACHE_ENTRIES = 400;

function fold(s = '') {
  return String(s || '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalizeIdeaKey(idea = '') {
  return String(idea || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 500);
}

export function normalizeClassifiedDomain(raw = '') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '');
  if (!clean) return '';
  if (VALID_DOMAIN_SET.has(clean)) return clean;
  if (DOMAIN_ALIAS_MAP.has(clean)) return DOMAIN_ALIAS_MAP.get(clean);
  const firstPart = clean.split(/[|/,\s]+/).find(Boolean) || '';
  if (VALID_DOMAIN_SET.has(firstPart)) return firstPart;
  if (DOMAIN_ALIAS_MAP.has(firstPart)) return DOMAIN_ALIAS_MAP.get(firstPart);
  return '';
}

/**
 * Deterministic fallback ONLY when AI is absent, errors, or returns an invalid domain.
 */
export function fallbackDetectDomainFromIdea(idea = '') {
  const text = fold(idea);
  if (!text) return 'generic';
  const rules = [
    ['education', /\b(flashcard|flashcards|vocabulary|vocab|quiz|lesson|lessons|course|courses|study|learn|student|tutor|the ghi nho|ghi nho|tu vung|hoc tap|bai hoc|khoa hoc|on tap|trac nghiem|hoc vien|hoc tieng)\b/],
    ['commerce', /\b(shop|store|cart|menu|order|orders|checkout|pos|inventory|catalog|product|products|milk.?tea|boba|cafe|coffee|restaurant|ca phe|ban hang|cua hang|gio hang|don hang|tra sua|san pham|thuc don|quan an|dat mon)\b/],
    ['game', /\b(game|play|score|player|canvas|snake|shoot|shooter|arcade|puzzle|tro choi|ban sung|xep hinh)\b/],
    ['finance', /\b(finance|budget|expense|expenses|wallet|invoice|ledger|accounting|chi tieu|ngan sach|thu chi|hoa don|vi tien|ke toan)\b/],
    ['booking', /\b(booking|appointment|appointments|reservation|salon|spa|clinic|dat lich|lich hen|phong kham)\b/],
    ['notes', /\b(note|notes|todo|todos|task|tasks|kanban|checklist|reminder|ghi chu|viec can lam|cong viec|nhac viec)\b/],
    ['crm', /\b(crm|customer|customers|client|clients|lead|leads|pipeline|khach hang)\b/],
    ['health', /\b(health|fitness|workout|calorie|calo|medical|medicine|suc khoe|the duc|y te|thuoc)\b/],
    ['media', /\b(media|gallery|photo|photos|portfolio|video|music|audio|podcast|bo suu tap|nhiep anh|thu vien anh|am nhac)\b/],
    ['social', /\b(social|community|forum|feed|comment|chat room|cong dong|dien dan|bang tin|ban be)\b/],
    ['ops', /\b(monitor|monitoring|uptime|server|node|devops|alert|giam sat|canh bao|may chu)\b/],
    ['cms', /\b(blog|cms|article|articles|publish|bai viet|tin tuc)\b/],
  ];
  for (const [dom, re] of rules) {
    if (re.test(text)) return dom;
  }
  return 'generic';
}

function getCacheMap(ai = null) {
  if (ai && typeof ai === 'object') {
    let map = AI_INSTANCE_CACHE.get(ai);
    if (!map) {
      map = new Map();
      AI_INSTANCE_CACHE.set(ai, map);
    }
    return map;
  }
  return GLOBAL_DOMAIN_CACHE;
}

function setCachedEntry(map, key, val) {
  if (!key) return;
  if (map.size >= MAX_CACHE_ENTRIES) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, val);
}

function isAiUsable(ai) {
  if (!ai || typeof ai !== 'object') return false;
  if (typeof ai.completeJson !== 'function' && typeof ai.complete !== 'function') return false;
  if (typeof ai.status === 'function') {
    try {
      const st = ai.status();
      if (st && st.configured === false) return false;
    } catch { /* assume mock/caller handled */ }
  }
  return true;
}

async function readMetadataDomain(sourceDir = '') {
  if (!sourceDir) return null;
  const candidates = [
    { path: path.join(sourceDir, '.builder-template.json'), pick: (d) => d?.domain || d?.analysisDomain, sourceOk: (d) => d?.domainSource !== 'local-fallback' },
    { path: path.resolve(sourceDir, '..', 'metadata', 'requirements.json'), pick: (d) => d?.domain, sourceOk: (d) => d?.domainSource !== 'local-fallback' && d?.source !== 'local-defaults' },
    { path: path.join(sourceDir, '.solohost', 'blueprint.json'), pick: (d) => d?.industry, sourceOk: () => true },
    { path: path.join(sourceDir, 'blueprint.json'), pick: (d) => d?.industry, sourceOk: () => true },
  ];
  for (const item of candidates) {
    try {
      const raw = await fs.readFile(item.path, 'utf8');
      const parsed = JSON.parse(raw);
      if (!item.sourceOk(parsed)) continue;
      const dom = normalizeClassifiedDomain(item.pick(parsed));
      if (dom && dom !== 'generic' && dom !== 'utility') {
        return dom;
      }
    } catch { /* optional */ }
  }
  return null;
}

export function buildDomainClassificationPrompt(idea = '') {
  return [
    'Classify the primary application domain contextually from the user request below (supporting any language such as Vietnamese, English, Indonesian, Spanish, French, Chinese, Japanese, Arabic, etc.).',
    'Consider the user\'s true intent and product purpose rather than isolated single words.',
    `Valid domains (pick exactly one): ${VALID_DOMAINS.join(', ')}.`,
    'Guidance:',
    '- commerce: online/offline store, cafe/tea/coffee shop, menu/cart/orders, inventory/POS.',
    '- education: flashcards, vocabulary study, quizzes, courses, lessons, spaced repetition, tutoring.',
    '- game: playable 2D/arcade/puzzle games, canvas games, leaderboards.',
    '- notes: personal notes, todo lists, task boards, kanban, checklists, reminders.',
    '- crm: customer/client management, leads, sales pipeline.',
    '- finance: expenses, income, budgets, invoices, wallets, accounting.',
    '- booking: appointments, reservations, schedules, clinics/salons.',
    '- health: fitness, workout logs, calories, medical/wellness trackers.',
    '- media: photo galleries, portfolios, music/video libraries.',
    '- social: communities, forums, social feeds, messaging.',
    '- ops: server/node monitoring, uptime, logs, devops dashboards.',
    '- cms: blogs, articles, publishing.',
    '- utility / generic: general utilities or unclear intent.',
    '',
    'Return ONLY valid JSON: {"domain":"<one valid domain>"}',
    '',
    `USER REQUEST: ${String(idea || '').trim().slice(0, 1200)}`,
  ].join('\n');
}

/**
 * Contextually classify the user request's domain using the existing AI (JSON),
 * caching by normalized idea + AI instance so AI is never called repeatedly.
 * Falls back to deterministic matching ONLY when AI errors, is unconfigured, or returns invalid domain.
 *
 * @returns {Promise<{ domain: string, source: 'ai'|'cached'|'metadata'|'fallback', usedAi: boolean, error?: string }>}
 */
export async function classifyDomainWithAi(idea = '', {
  ai = null,
  cachedDomain = '',
  sourceDir = '',
  projectId = null,
  timeoutMs = 12_000,
} = {}) {
  const preSupplied = normalizeClassifiedDomain(cachedDomain);
  if (preSupplied) {
    return { domain: preSupplied, source: 'cached', usedAi: false };
  }

  const metaDom = await readMetadataDomain(sourceDir);
  if (metaDom) {
    return { domain: metaDom, source: 'metadata', usedAi: false };
  }

  const ideaText = String(idea || '').trim();
  if (!ideaText) {
    return { domain: 'generic', source: 'fallback', usedAi: false };
  }

  const key = normalizeIdeaKey(ideaText);
  const cache = getCacheMap(ai);
  if (cache.has(key)) {
    return { ...cache.get(key), usedAi: false, cached: true };
  }

  if (!isAiUsable(ai)) {
    return {
      domain: fallbackDetectDomainFromIdea(ideaText),
      source: 'fallback',
      usedAi: false,
    };
  }

  const prompt = buildDomainClassificationPrompt(ideaText);
  const system = 'Return ONLY valid JSON {"domain":"<valid_domain>"} with no markdown fences and no explanation.';

  try {
    let rawRes = null;
    if (typeof ai.completeJson === 'function') {
      rawRes = await ai.completeJson({
        task: 'CLASSIFY',
        system,
        prompt,
        projectId,
        timeoutMs,
        allowWeakModel: true,
        validateJson: (obj) => Boolean(obj && typeof obj === 'object' && normalizeClassifiedDomain(obj.domain)),
      });
    } else {
      rawRes = await ai.complete({
        task: 'CLASSIFY',
        system,
        prompt,
        json: true,
        projectId,
        timeoutMs,
        allowWeakModel: true,
      });
    }
    const parsed = (rawRes?.json && typeof rawRes.json === 'object')
      ? rawRes.json
      : extractJson(rawRes?.text || rawRes || '');
    const normalized = normalizeClassifiedDomain(parsed?.domain);
    if (normalized) {
      const result = { domain: normalized, source: 'ai', usedAi: true };
      setCachedEntry(cache, key, { domain: normalized, source: 'ai' });
      return result;
    }
    // AI returned an invalid or empty domain -> fallback ONCE and remember in session cache
    const fb = fallbackDetectDomainFromIdea(ideaText);
    const invalidResult = { domain: fb, source: 'fallback', usedAi: true, error: 'INVALID_AI_DOMAIN' };
    setCachedEntry(cache, key, { domain: fb, source: 'fallback' });
    return invalidResult;
  } catch (err) {
    const fb = fallbackDetectDomainFromIdea(ideaText);
    const errResult = {
      domain: fb,
      source: 'fallback',
      usedAi: true,
      error: String(err?.message || err || 'AI_ERROR').slice(0, 160),
    };
    setCachedEntry(cache, key, { domain: fb, source: 'fallback' });
    return errResult;
  }
}

export default {
  VALID_DOMAINS,
  normalizeClassifiedDomain,
  fallbackDetectDomainFromIdea,
  classifyDomainWithAi,
  buildDomainClassificationPrompt,
};
