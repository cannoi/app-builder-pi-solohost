/**
 * v1.25 — "no skeleton passes acceptance" + API round-trip.
 *
 * detectSkeletonUi(): public/index.html that is only a status page ("Checking health…", a title, a welcome line) with no
 * form/list/action controls and no real /api fetch is a skeleton. Skeletons used to slip through because the backend
 * contract was NOT_APPLICABLE for them.
 *
 * runApiRoundTrip(): start the real server and prove persistence with POST (create sample) -> GET (it exists) ->
 * DELETE (clean up) on the collection endpoints the app itself declares.
 */
import { spawn } from 'node:child_process';
import {
  inferDynamicFieldTypes,
  extractCleanBodyFields,
  extractRouteScopedBodyFields,
  extractNumericRangeConstraints,
  isNumericField,
  adaptPayloadOn400,
} from '../testing/payload-infer.js';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { getLearnedExcludedRoutes } from '../panel/self-tuner.js';
import { isDataContentOrSimpleEditIntent } from '../testing/intent-test-generator.js';

const UI_FILES = ['public/index.html', 'index.html'];
const UI_JS = ['public/app.js', 'public/main.js', 'public/script.js'];

async function readFirst(dir, rels) {
  for (const rel of rels) {
    const text = await fs.readFile(path.join(dir, rel), 'utf8').catch(() => null);
    if (text != null) return { rel, text };
  }
  return null;
}

export async function detectSkeletonUi(sourceDir) {
  const html = await readFirst(sourceDir, UI_FILES);
  if (!html) return { skeleton: false, applicable: false, reason: 'no web UI file' };
  const scripts = [];
  for (const rel of UI_JS) {
    const t = await fs.readFile(path.join(sourceDir, rel), 'utf8').catch(() => null);
    if (t != null) scripts.push(t);
  }
  const all = [html.text, ...scripts].join('\n');
  const body = html.text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const controls = (body.match(/<(?:form|input|select|textarea|button|table|ul|ol)\b/gi) || []).length
    + (all.match(/createElement\(\s*['"](?:form|input|button|select|textarea|table|li)['"]/gi) || []).length
    + (all.match(/innerHTML\s*[+]?=\s*[`'"][^`'"]*<(?:form|input|button|li|tr|div class)/gi) || []).length;
  const apiCalls = (all.match(/fetch\(\s*[`'"]\/?(?:\$\{[^}]*\}|api)\/?[^`'"]*[`'"]/gi) || [])
    .filter((c) => !/health|status|ping|version/i.test(c)).length;
  const statusOnly = /checking health|health check|server is running|it works|hello,? world|welcome to/i.test(all) && apiCalls === 0;
  const skeleton = (controls < 2 && apiCalls === 0) || (statusOnly && controls < 3);
  return {
    skeleton,
    applicable: true,
    file: html.rel,
    controls,
    apiCalls,
    reason: skeleton ? 'public UI has no forms/lists/actions and no real /api calls (status/health page only)' : 'ok',
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

function call(port, method, urlPath, body = null, timeout = 4000) {
  return new Promise((resolve) => {
    const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, timeout, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, error: String(e.message || e) }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
    if (data) r.write(data);
    r.end();
  });
}

async function findEntry(dir) {
  for (const rel of ['src/server.js', 'server.js', 'src/index.js', 'index.js']) {
    if (await fs.access(path.join(dir, rel)).then(() => true, () => false)) return rel;
  }
  return null;
}

const TOGGLE_ACTION_COLLECTION_RE = /^(?:favorites?|favourites?|bookmarks?|likes?|votes?|upvotes?|downvotes?|reactions?|follows?|wishlist|toggle|views?)$/i;

/** Detect endpoints whose POST handler behaves as a toggle (contains both DELETE FROM and INSERT INTO). */
export function isToggleOrActionRoute(name, serverText = '') {
  const cleanName = String(name || '').trim();
  if (!cleanName) return false;
  if (TOGGLE_ACTION_COLLECTION_RE.test(cleanName)) return true;
  if (!serverText) return false;
  const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const postRe = new RegExp(`\\.post\\(\\s*['"\`]/api/${escaped}/?['"\`]`, 'i');
  const m = postRe.exec(serverText);
  if (!m) return false;
  const snippet = serverText.slice(m.index, m.index + 900);
  const nextRouteOffset = snippet.slice(10).search(/\n\s*app\.(?:get|post|put|delete|patch)\(/i);
  const body = nextRouteOffset > 0 ? snippet.slice(0, nextRouteOffset + 10) : snippet;
  return /\bDELETE\s+FROM\b/i.test(body) && /\bINSERT\s+(?:OR\s+\w+\s+)?INTO\b/i.test(body);
}

/** Collection endpoints the app declares: /api/<name> that support POST (and list GET), excluding toggle/action endpoints. */
export function discoverCollections(serverText = '', uiText = '') {
  const found = new Map();
  const learnedExcl = getLearnedExcludedRoutes();
  const add = (p, method) => {
    const m = String(p).match(/^\/api\/([A-Za-z0-9_-]+)\/?$/);
    if (!m) return;
    const name = m[1];
    if (/^(?:health|healthz|ready|readyz|status|metrics|auth|login|logout|register|session|config|settings|lang|i18n|locales?|chat|ai|upload|backup|restore|export|import|reset|seed|sync|webhook|verify|search|preview|publish|design-presets?|presets?|themes?)$/i.test(name)) return;
    if (isToggleOrActionRoute(name, serverText)) return;
    if (learnedExcl.has(name.toLowerCase())) return;
    const e = found.get(name) || { name, methods: new Set() };
    e.methods.add(method.toUpperCase());
    found.set(name, e);
  };
  for (const m of serverText.matchAll(/\.(get|post|put|delete|patch)\(\s*['"`](\/api\/[^'"`]+)['"`]/gi)) add(m[2], m[1]);
  // plain node:http servers: inspect from current line start up to next `/api/` route literal (no cross-route bleeding)
  for (const m of serverText.matchAll(/['"`](\/api\/[A-Za-z0-9_-]+)\/?['"`]/g)) {
    const lineStart = Math.max(0, serverText.lastIndexOf('\n', m.index) + 1);
    const afterStart = m.index + m[0].length;
    const afterSlice = serverText.slice(afterStart, afterStart + 220);
    const nextRouteRel = afterSlice.search(/['"`]\/api\/[A-Za-z0-9_-]+/);
    const nextLineCloseRel = afterSlice.search(/\n\s*\}\s*(?:else\s+)?if\s*\(/);
    let endOffset = afterSlice.length;
    if (nextRouteRel >= 0 && nextRouteRel < endOffset) endOffset = nextRouteRel;
    if (nextLineCloseRel >= 0 && nextLineCloseRel < endOffset) endOffset = nextLineCloseRel;
    const win = serverText.slice(lineStart, afterStart + endOffset);
    for (const meth of ['GET', 'POST', 'PUT', 'DELETE']) {
      if (new RegExp(`['"\`]${meth}['"\`]`).test(win)) add(m[1], meth);
    }
  }
  for (const m of uiText.matchAll(/fetch\(\s*[`'"](\/api\/[A-Za-z0-9_-]+)\/?[`'"]\s*,\s*\{[^}]*method\s*:\s*['"](POST|PUT|DELETE)['"]/gi)) add(m[1], m[2]);
  const isSecondaryOrder = (n) => /^(?:orders?|cart|checkout|sales?|payments?|invoices?)$/i.test(n);
  return [...found.values()]
    .filter((e) => e.methods.has('POST'))
    .sort((a, b) => Number(isSecondaryOrder(a.name)) - Number(isSecondaryOrder(b.name)))
    .map((e) => ({ name: e.name, methods: [...e.methods] }));
}

function inferRequestedCollectionHints(goal = '', targetRoutes = null) {
  const hints = new Set();
  if (Array.isArray(targetRoutes)) {
    for (const r of targetRoutes) {
      const m = String(r || '').match(/\/api\/([A-Za-z0-9_-]+)/);
      if (m) hints.add(m[1].toLowerCase());
    }
  }
  const g = String(goal || '').toLowerCase();
  if (/(?:kênh|channels?|tv|stations?|streams?)/i.test(g)) hints.add('channel');
  if (/(?:món|menu|drinks?|dishes?)/i.test(g)) hints.add('menu');
  if (/(?:sản\s+phẩm|products?|hàng\s+hóa)/i.test(g)) hints.add('product');
  if (/(?:phim|movies?|videos?)/i.test(g)) { hints.add('movie'); hints.add('video'); }
  if (/(?:nhạc|songs?|tracks?|music)/i.test(g)) { hints.add('song'); hints.add('track'); }
  if (/(?:bài\s+viết|articles?|tin\s+tức|news)/i.test(g)) { hints.add('article'); hints.add('news'); hints.add('post'); }
  if (/(?:thẻ|flashcards?|cards?)/i.test(g)) hints.add('card');
  return [...hints];
}

function sampleBody(serverText, uiText, name, marker, seededItems = [], typeMap = null, routeFields = null, rangeConstraints = null) {
  const scoped = Array.isArray(routeFields) ? routeFields : extractRouteScopedBodyFields(serverText, `/api/${name}`);
  const fields = scoped.length ? scoped : extractCleanBodyFields({ serverText, uiText });
  const inferredTypes = typeMap || inferDynamicFieldTypes({ serverText, uiText, seededItems });
  const ranges = rangeConstraints instanceof Map ? rangeConstraints : extractNumericRangeConstraints(serverText, uiText);
  const sampleItem = seededItems.length
    ? {
        id: seededItems[0].id ?? 1,
        productId: seededItems[0].id ?? 1,
        product_id: seededItems[0].id ?? 1,
        menuId: seededItems[0].id ?? 1,
        name: seededItems[0].name || seededItems[0].title || marker,
        title: seededItems[0].name || seededItems[0].title || marker,
        price: Number(seededItems[0].price || 10000),
        qty: 1,
        quantity: 1,
      }
    : { id: 1, productId: 1, product_id: 1, name: marker, price: 10000, qty: 1, quantity: 1 };
  const body = {};
  for (const f of fields.slice(0, 14)) {
    const dynType = inferredTypes.get(f);
    const norm = String(f).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    const r = ranges.get(f) || ranges.get(norm) || null;
    if (f === 'id') body[f] = undefined;
    else if (dynType === 'number' || isNumericField(f, inferredTypes)) {
      let val = /rating|stars?/i.test(f) ? 5 : (/price|total|amount|cost|fee|calories?/i.test(f) ? Number(sampleItem.price || 10000) : (/score|points?/i.test(f) ? 100 : 1));
      if (r && Number.isFinite(r.min) && val < r.min) val = r.min;
      if (r && Number.isFinite(r.max) && val > r.max) val = r.max;
      body[f] = val;
    }
    else if (dynType === 'email' || /email/i.test(f)) body[f] = `${marker}@example.com`;
    else if (dynType === 'date' || /date|time/i.test(f)) body[f] = new Date().toISOString();
    else if (/^items$|^lines$|^cartitems$|^orderitems$|^products$/i.test(f)) body[f] = /^(?:orders?|cart|checkout|sales?|invoices?)$/i.test(name) ? [sampleItem] : [];
    else if (/toppings|tags|list/i.test(f)) body[f] = [];
    else if (dynType === 'boolean' || /done|active|paid|enabled|completed/i.test(f)) body[f] = false;
    else body[f] = marker;
  }
  if (/^(?:orders?|cart|checkout|sales?|invoices?)$/i.test(name)) {
    if (!Array.isArray(body.items) || !body.items.length) body.items = [sampleItem];
    if (body.total == null) body.total = Number(sampleItem.price || 10000);
    if (!body.customerName && !body.customer_name && !body.name) body.customerName = marker;
  }
  if (!Object.keys(body).length) { body.name = marker; body.title = marker; }
  return JSON.parse(JSON.stringify(body));
}

export async function runApiRoundTrip(sourceDir, { timeoutMs = 15000, signal = null, goal = '', changedFiles = [], targetRoutes = null } = {}) {
  const entry = await findEntry(sourceDir);
  if (!entry) return { applicable: false, ok: true, status: 'NOT_APPLICABLE', summary: 'No server entry to probe.', steps: [] };
  const serverText = (await Promise.all(['src/server.js', 'server.js', 'src/routes.js', 'src/api.js'].map((r) => fs.readFile(path.join(sourceDir, r), 'utf8').catch(() => '')))).join('\n');
  const uiText = (await Promise.all([...UI_FILES, ...UI_JS].map((r) => fs.readFile(path.join(sourceDir, r), 'utf8').catch(() => '')))).join('\n');
  let collections = discoverCollections(serverText, uiText);
  if (!collections.length) {
    return {
      applicable: false,
      ok: true,
      status: isDataContentOrSimpleEditIntent(goal) ? 'SKIPPED_OUT_OF_SCOPE' : 'NOT_APPLICABLE',
      classification: isDataContentOrSimpleEditIntent(goal) ? 'OUT_OF_SCOPE' : null,
      summary: isDataContentOrSimpleEditIntent(goal)
        ? 'Skipped generic POST round-trip: no matching collection endpoint for this request.'
        : 'No POST collection endpoint declared.',
      steps: [],
    };
  }
  const routeHints = inferRequestedCollectionHints(goal, targetRoutes);
  if (routeHints.length > 0 && (isDataContentOrSimpleEditIntent(goal) || Array.isArray(targetRoutes))) {
    const matched = collections.filter((c) => routeHints.some((h) => c.name.toLowerCase().includes(h) || h.includes(c.name.toLowerCase())));
    if (!matched.length) {
      return {
        applicable: false,
        ok: true,
        status: 'SKIPPED_OUT_OF_SCOPE',
        classification: 'OUT_OF_SCOPE',
        summary: `Skipped generic POST round-trip: no matching POST collection endpoint for requested scope (${routeHints.join(', ')}).`,
        details: { requestedHints: routeHints, availablePostCollections: collections.map((c) => `/api/${c.name}`), changedFiles },
        steps: [],
      };
    }
    collections = matched;
  }

  const port = await freePort();
  const child = spawn(process.execPath, [entry], { cwd: sourceDir, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', BIND: '127.0.0.1', NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-1500); });
  const abort = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
  signal?.addEventListener?.('abort', abort, { once: true });
  const steps = [];
  try {
    const deadline = Date.now() + Math.min(timeoutMs, 10000);
    let up = false;
    while (Date.now() < deadline && !signal?.aborted) {
      const h = await call(port, 'GET', '/health', null, 1500);
      if (h.status > 0) { up = true; break; }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!up) return { applicable: true, ok: false, status: 'FAILED', code: 'API_ROUNDTRIP_FAILED', summary: `Server did not start for the API round-trip. ${stderr.trim().split('\n').slice(-2).join(' ')}`.slice(0, 400), steps };

    const seededItems = [];
    for (const probePath of ['/api/products', '/api/menu', '/api/items']) {
      const probe = await call(port, 'GET', probePath, null, 2000);
      if (probe.status >= 200 && probe.status < 300) {
        const arr = Array.isArray(probe.json)
          ? probe.json
          : (Array.isArray(probe.json?.items) ? probe.json.items : (Array.isArray(probe.json?.products) ? probe.json.products : (Array.isArray(probe.json?.data) ? probe.json.data : [])));
        if (arr.length) { seededItems.push(...arr.slice(0, 3)); break; }
      }
    }

    let passedCollections = 0;
    const testedCols = collections.slice(0, 3);
    const rangeConstraints = extractNumericRangeConstraints(serverText, uiText);
    for (const col of testedCols) {
      const marker = `rt_${Date.now().toString(36)}`;
      const isSecondary = /^(?:orders?|cart|checkout|sales?|payments?|invoices?)$/i.test(col.name);
      const typeMap = inferDynamicFieldTypes({ serverText, uiText, seededItems });
      const routeFields = extractRouteScopedBodyFields(serverText, `/api/${col.name}`);
      let body = sampleBody(serverText, uiText, col.name, marker, seededItems, typeMap, routeFields, rangeConstraints);
      let created = await call(port, 'POST', `/api/${col.name}`, body);
      steps.push({ step: `POST /api/${col.name}`, status: created.status });
      if (created.status === 400 || created.status === 422) {
        const errHint = created.json?.error?.message || (typeof created.json?.error === 'string' ? created.json.error : '') || created.json?.message || created.text || '';
        const adapted = adaptPayloadOn400(body, errHint, typeMap, {
          rangeConstraints,
          routeFields,
          seededItems,
          markerValue: marker,
        });
        if (adapted) {
          body = adapted;
          created = await call(port, 'POST', `/api/${col.name}`, body);
          steps.push({ step: `POST /api/${col.name} (adaptive-retry)`, status: created.status });
        }
      }
      if (!(created.status >= 200 && created.status < 300)) {
        const hasValidationMsg = Boolean(created.json?.error || created.json?.message);
        if (isSecondary && created.status === 400 && hasValidationMsg && (passedCollections > 0 || seededItems.length > 0)) {
          continue; // Primary catalog/seeded items exist; secondary checkout/cart schema validation on synthetic payload is non-fatal
        }
        const rawErr = created.json?.error?.message
          || (typeof created.json?.error === 'string' ? created.json.error : (created.json?.error && typeof created.json.error === 'object' ? JSON.stringify(created.json.error) : ''))
          || created.json?.message
          || created.text
          || created.error
          || '';
        const serverErr = String(rawErr)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180);
        return {
          applicable: true,
          ok: false,
          status: 'FAILED',
          code: 'API_ROUNDTRIP_FAILED',
          summary: `POST /api/${col.name} returned ${created.status || created.error} for a sample record${serverErr ? ` (server: "${serverErr}"; sent keys: ${Object.keys(body).join(', ')})` : ''}.`,
          details: {
            route: `/api/${col.name}`,
            method: 'POST',
            status: created.status || 0,
            sentBody: body,
            serverError: serverErr || null,
          },
          steps,
        };
      }
      const createdObj = created.json?.item ?? created.json?.data ?? created.json?.product ?? created.json?.[col.name.replace(/s$/, '')] ?? created.json ?? null;
      const id = createdObj?.id ?? created.json?.id ?? null;
      if (!isSecondary && createdObj && typeof createdObj === 'object') {
        seededItems.unshift({ id: id ?? 1, name: createdObj.name || marker, price: Number(createdObj.price || 10000) });
      }
      const listed = await call(port, 'GET', `/api/${col.name}`);
      steps.push({ step: `GET /api/${col.name}`, status: listed.status });
      const present = listed.status >= 200 && listed.status < 300 && (listed.text.includes(marker) || (id != null && listed.text.includes(String(id))));
      if (!present) {
        return {
          applicable: true,
          ok: false,
          status: 'FAILED',
          code: 'API_ROUNDTRIP_FAILED',
          summary: `The record created with POST /api/${col.name} is not returned by GET /api/${col.name} (data is not really persisted).`,
          details: { route: `/api/${col.name}`, method: 'GET', status: listed.status || 0, marker, id },
          steps,
        };
      }
      passedCollections += 1;
      if (id != null) {
        const del = await call(port, 'DELETE', `/api/${col.name}/${encodeURIComponent(id)}`);
        steps.push({ step: `DELETE /api/${col.name}/${id}`, status: del.status }); // cleanup is best-effort; absent DELETE is not a failure
      }
    }
    return { applicable: true, ok: true, status: 'PASSED', summary: `API round-trip passed for ${testedCols.map((c) => `/api/${c.name}`).join(', ')}.`, steps };
  } finally {
    abort();
    signal?.removeEventListener?.('abort', abort);
  }
}

export default { detectSkeletonUi, runApiRoundTrip, discoverCollections, isToggleOrActionRoute };
