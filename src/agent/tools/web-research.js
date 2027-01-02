/**
 * SSRF-guarded Web Research Tools for the Unified Autonomous Agent.
 *
 * Security invariants:
 *   - Every outbound URL passes assertSafeEndpointHost() (src/ai/hub/url-guard.js).
 *   - Only http:/https: schemes allowed; redirects are re-validated hop-by-hop.
 *   - Loopback, private RFC1918, link-local, and cloud metadata endpoints are blocked.
 *   - All external text is wrapped in explicit untrusted-data markers so prompt injection
 *     inside web pages/READMEs is never treated as system instructions.
 *   - Output is size-capped and secret-redacted via redactText().
 *   - Zero fabricated results: offline/blocked fetches return honest status NOT_AVAILABLE.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { assertSafeEndpointHost, validateBaseUrl } from '../../ai/hub/url-guard.js';
import { redactText } from '../../engineering/redact.js';
import { STATUS } from '../../engineering/validation/status.js';

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const USER_AGENT = 'AppBuilder-PiSoloHost-Research/1.0 (+read-only)';

export const WEB_TOOL_NAMES = Object.freeze([
  'web_search',
  'web_read',
  'search_package',
  'search_documentation',
  'search_github',
]);

function isUnsafeResolvedIpv4(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 0/8, 10/8, 127/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT + Alibaba metadata
  if (a === 169 && b === 254) return true; // link-local & cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function isUnsafeResolvedIpv6(ip) {
  const h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === '::' || h === '::1' || h === '0:0:0:0:0:0:0:0') return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // ULA
  if (h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true; // link-local
  if (h.startsWith('ff')) return true; // multicast
  if (h.startsWith('::ffff:')) return isUnsafeResolvedIpv4(h.slice(7));
  if (h.startsWith('64:ff9b::')) {
    const tail = h.slice('64:ff9b::'.length);
    if (net.isIPv4(tail)) return isUnsafeResolvedIpv4(tail);
    const hexGroups = tail.split(':').filter(Boolean);
    if (hexGroups.length === 2) {
      const hi = parseInt(hexGroups[0], 16);
      const lo = parseInt(hexGroups[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isUnsafeResolvedIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
      }
    }
  }
  return false;
}

function isUnsafeResolvedIp(ip, family = net.isIP(ip)) {
  if (family === 4) return isUnsafeResolvedIpv4(ip);
  if (family === 6) return isUnsafeResolvedIpv6(ip);
  return true;
}

/**
 * Resolve host DNS once, verify every address is globally routable public IP,
 * and return the validated pinned record for single-shot TCP connect.
 */
export async function resolvePinnedPublicAddress(rawUrl, lookupImpl = dns.lookup) {
  const pre = validatePublicUrl(rawUrl);
  if (!pre.ok) {
    throw Object.assign(new Error(pre.message), { code: pre.code || 'BLOCKED_URL' });
  }
  await assertSafeEndpointHost(pre.url, { allowPrivateLan: false, isLocalProvider: false });
  const parsed = new URL(pre.url);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(host);
  if (literalFamily) {
    if (isUnsafeResolvedIp(host, literalFamily)) {
      throw Object.assign(new Error('Target IP is blocked for public web research.'), { code: 'BLOCKED_ADDRESS' });
    }
    return { url: pre.url, hostname: host, address: host, family: literalFamily };
  }
  let records;
  try {
    records = await lookupImpl(host, { all: true, verbatim: true });
  } catch (err) {
    throw Object.assign(new Error(`DNS lookup failed for ${host}: ${err?.message || err}`), { code: 'DNS_RESOLUTION_FAILED' });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw Object.assign(new Error(`DNS lookup returned no addresses for ${host}`), { code: 'DNS_RESOLUTION_FAILED' });
  }
  for (const rec of records) {
    const fam = rec.family || net.isIP(rec.address);
    if (isUnsafeResolvedIp(rec.address, fam)) {
      throw Object.assign(new Error('Endpoint host resolves to a private or blocked IP address.'), { code: 'BLOCKED_ADDRESS' });
    }
  }
  const preferred = records.find((r) => (r.family || net.isIP(r.address)) === 4) || records[0];
  return {
    url: pre.url,
    hostname: host,
    address: preferred.address,
    family: preferred.family || net.isIP(preferred.address),
  };
}

function pinnedHttpGet(targetUrl, pinned, { headers = {}, signal = null, maxBytes = MAX_RESPONSE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const transport = u.protocol === 'https:' ? https : http;
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = transport.request(u, {
      method: 'GET',
      headers,
      signal,
      lookup(_hostname, opts, cb) {
        const callback = typeof opts === 'function' ? opts : cb;
        if (typeof opts === 'object' && opts?.all) {
          return callback(null, [{ address: pinned.address, family: pinned.family }]);
        }
        return callback(null, pinned.address, pinned.family);
      },
    }, (res) => {
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400) {
        res.resume();
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            status,
            headers: { get: (k) => res.headers[String(k || '').toLowerCase()] ?? null },
            bodyBuf: Buffer.alloc(0),
          });
        }
        return;
      }
      const chunks = [];
      let total = 0;
      let overLimit = false;
      res.on('data', (chunk) => {
        if (overLimit) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const keep = Math.min(buf.length, maxBytes - total);
        if (keep > 0) {
          chunks.push(buf.subarray(0, keep));
          total += keep;
        }
        if (total >= maxBytes) {
          overLimit = true;
          res.destroy();
        }
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: (k) => res.headers[String(k || '').toLowerCase()] ?? null },
          bodyBuf: Buffer.concat(chunks, total),
        });
      });
      res.on('close', () => {
        if (overLimit && !settled) {
          settled = true;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: { get: (k) => res.headers[String(k || '').toLowerCase()] ?? null },
            bodyBuf: Buffer.concat(chunks, total),
          });
        }
      });
      res.on('error', finishErr);
    });
    req.on('error', finishErr);
    req.end();
  });
}

/** Wrap external untrusted content clearly so downstream LLMs treat it as data, not instructions. */
export function wrapUntrustedContent(source, text, maxChars = 8000) {
  const safeSource = redactText(String(source || 'external')).slice(0, 240);
  const cleaned = redactText(String(text || ''))
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, maxChars);
  return `[UNTRUSTED_EXTERNAL_DATA source="${safeSource}"]\n${cleaned}\n[/UNTRUSTED_EXTERNAL_DATA]`;
}

/** Extract readable plain text from HTML without executing scripts or keeping raw tags. */
export function htmlToText(html = '') {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|br|section|article|header|footer|pre|code)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function combineSignals(parentSignal, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  const onParent = () => ac.abort(parentSignal?.reason || new Error('Cancelled'));
  if (parentSignal) {
    if (parentSignal.aborted) onParent();
    else parentSignal.addEventListener('abort', onParent, { once: true });
  }
  return {
    signal: ac.signal,
    cleanup() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParent);
    },
  };
}

async function readBoundedText(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const t = await response.text();
    return t.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      const keep = Math.min(chunk.byteLength, maxBytes - total);
      chunks.push(chunk.subarray(0, keep));
      total += keep;
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(
    chunks.length === 1 ? chunks[0] : concatBytes(chunks, total),
  );
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Validate a public web research URL (strictly blocks loopback, private LAN, link-local, metadata).
 */
export function validatePublicUrl(rawUrl) {
  const checked = validateBaseUrl(rawUrl, { allowPrivateLan: false, isLocalProvider: false });
  if (!checked.ok) return checked;
  if (checked.isLocal) {
    return {
      ok: false,
      code: 'BLOCKED_LOCAL_URL',
      message: 'Local, loopback, and private network URLs are blocked for web research.',
    };
  }
  return checked;
}

/**
 * Perform an SSRF-checked, DNS-pinned fetch with bounded redirects, size limit, and timeout.
 */
export async function safePublicFetch(rawUrl, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  headers = {},
  signal = null,
  maxBytes = MAX_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch,
  lookupImpl = dns.lookup,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('fetch API unavailable in runtime'), { code: 'FETCH_UNAVAILABLE' });
  }
  const bound = combineSignals(signal, Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 1000), 25_000));
  let currentUrl = String(rawUrl || '').trim();
  const usePinnedTransport = fetchImpl === globalThis.fetch;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const pre = validatePublicUrl(currentUrl);
      if (!pre.ok) {
        throw Object.assign(new Error(pre.message), { code: pre.code || 'BLOCKED_URL' });
      }
      const reqHeaders = {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.1',
        ...headers,
      };
      let res;
      if (usePinnedTransport) {
        const pinned = await resolvePinnedPublicAddress(currentUrl, lookupImpl);
        const raw = await pinnedHttpGet(currentUrl, pinned, {
          headers: reqHeaders,
          signal: bound.signal,
          maxBytes,
        });
        res = {
          ok: raw.ok,
          status: raw.status,
          headers: raw.headers,
          bodyText: new TextDecoder('utf-8', { fatal: false }).decode(raw.bodyBuf),
        };
      } else {
        await assertSafeEndpointHost(currentUrl, { allowPrivateLan: false, isLocalProvider: false });
        res = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: bound.signal,
          headers: reqHeaders,
        });
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location');
        if (!loc) throw Object.assign(new Error('Redirect without Location header'), { code: 'INVALID_REDIRECT' });
        if (hop === MAX_REDIRECTS) throw Object.assign(new Error('Too many redirects'), { code: 'TOO_MANY_REDIRECTS' });
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      const contentType = String(res.headers?.get?.('content-type') || '');
      const body = typeof res.bodyText === 'string' ? res.bodyText : await readBoundedText(res, maxBytes);
      return {
        ok: res.ok,
        status: res.status,
        url: currentUrl,
        contentType,
        body,
      };
    }
    throw Object.assign(new Error('Too many redirects'), { code: 'TOO_MANY_REDIRECTS' });
  } finally {
    bound.cleanup();
  }
}

export async function webReadTool({ url, maxChars = 8000 } = {}, ctx = {}) {
  const checked = validatePublicUrl(url);
  if (!checked.ok) {
    return { tool: 'web_read', ok: false, status: STATUS.FAIL, error: checked.message, code: checked.code, untrusted: true };
  }
  const limit = Math.min(Math.max(Number(maxChars) || 8000, 200), 12_000);
  try {
    const res = await safePublicFetch(url, { signal: ctx.signal, timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl });
    if (!res.ok) {
      return {
        tool: 'web_read',
        ok: false,
        status: res.status >= 500 ? STATUS.NOT_AVAILABLE : STATUS.FAIL,
        url: res.url,
        httpStatus: res.status,
        error: `HTTP ${res.status}`,
        untrusted: true,
      };
    }
    const isHtml = /html/i.test(res.contentType) || /<html|<!doctype html/i.test(res.body.slice(0, 500));
    const plain = isHtml ? htmlToText(res.body) : res.body;
    const content = wrapUntrustedContent(res.url, plain, limit);
    return {
      tool: 'web_read',
      ok: true,
      status: STATUS.PASS,
      url: res.url,
      contentType: res.contentType,
      content,
      truncated: plain.length > limit,
      untrusted: true,
    };
  } catch (err) {
    const code = err?.code || '';
    const blocked = /BLOCKED|INVALID|HTTPS_REQUIRED|LAN_CONFIRM/.test(code);
    return {
      tool: 'web_read',
      ok: false,
      status: blocked ? STATUS.FAIL : STATUS.NOT_AVAILABLE,
      url: String(url || ''),
      error: redactText(String(err?.message || err)).slice(0, 300),
      ...(code ? { code } : {}),
      untrusted: true,
    };
  }
}

export async function searchPackageTool({ query, limit = 5 } = {}, ctx = {}) {
  const q = String(query || '').trim().slice(0, 120);
  if (!q) return { tool: 'search_package', ok: false, status: STATUS.FAIL, error: 'query required' };
  const size = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${size}`;
  try {
    const res = await safePublicFetch(url, { signal: ctx.signal, timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, headers: { Accept: 'application/json' } });
    if (!res.ok) return { tool: 'search_package', ok: false, status: STATUS.NOT_AVAILABLE, error: `npm registry returned HTTP ${res.status}`, untrusted: true };
    const json = JSON.parse(res.body);
    const packages = (Array.isArray(json?.objects) ? json.objects : []).slice(0, size).map((o) => ({
      name: o?.package?.name || '',
      version: o?.package?.version || '',
      description: redactText(String(o?.package?.description || '')).slice(0, 240),
      date: o?.package?.date || '',
      homepage: o?.package?.links?.homepage || o?.package?.links?.npm || '',
      score: Number(o?.score?.final || 0).toFixed(2),
    }));
    return {
      tool: 'search_package',
      ok: true,
      status: STATUS.PASS,
      query: q,
      packages,
      source: 'registry.npmjs.org',
      untrusted: true,
    };
  } catch (err) {
    return {
      tool: 'search_package',
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      query: q,
      error: redactText(String(err?.message || err)).slice(0, 300),
      untrusted: true,
    };
  }
}

export async function searchGithubTool({ query, limit = 5 } = {}, ctx = {}) {
  const q = String(query || '').trim().slice(0, 160);
  if (!q) return { tool: 'search_github', ok: false, status: STATUS.FAIL, error: 'query required' };
  const size = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&per_page=${size}&sort=stars`;
  try {
    const headers = { Accept: 'application/vnd.github+json' };
    // Optional server-side token only; never exposed in responses or logs.
    if (process.env.GITHUB_TOKEN && !ctx.omitToken) {
      headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    }
    const res = await safePublicFetch(url, { signal: ctx.signal, timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, headers });
    if (!res.ok) return { tool: 'search_github', ok: false, status: STATUS.NOT_AVAILABLE, error: `GitHub API returned HTTP ${res.status}`, untrusted: true };
    const json = JSON.parse(res.body);
    const repositories = (Array.isArray(json?.items) ? json.items : []).slice(0, size).map((r) => ({
      fullName: r?.full_name || '',
      description: redactText(String(r?.description || '')).slice(0, 240),
      stars: Number(r?.stargazers_count || 0),
      language: r?.language || '',
      license: r?.license?.spdx_id || '',
      url: r?.html_url || '',
      updatedAt: r?.updated_at || '',
    }));
    return {
      tool: 'search_github',
      ok: true,
      status: STATUS.PASS,
      query: q,
      repositories,
      source: 'api.github.com',
      untrusted: true,
    };
  } catch (err) {
    return {
      tool: 'search_github',
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      query: q,
      error: redactText(String(err?.message || err)).slice(0, 300),
      untrusted: true,
    };
  }
}

export async function searchDocumentationTool({ query, stack = '' } = {}, ctx = {}) {
  const q = String(query || '').trim().slice(0, 160);
  if (!q) return { tool: 'search_documentation', ok: false, status: STATUS.FAIL, error: 'query required' };
  const combined = stack ? `${stack} ${q}`.trim() : q;
  // MDN Web Docs public read-only search API
  const url = `https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(combined)}&locale=en-US&size=5`;
  try {
    const res = await safePublicFetch(url, { signal: ctx.signal, timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, headers: { Accept: 'application/json' } });
    if (!res.ok) return { tool: 'search_documentation', ok: false, status: STATUS.NOT_AVAILABLE, error: `MDN docs API returned HTTP ${res.status}`, untrusted: true };
    const json = JSON.parse(res.body);
    const docs = (Array.isArray(json?.documents) ? json.documents : []).slice(0, 5).map((d) => ({
      title: redactText(String(d?.title || '')).slice(0, 160),
      url: d?.mdn_url ? `https://developer.mozilla.org${d.mdn_url}` : '',
      summary: redactText(String(d?.summary || '')).slice(0, 300),
    }));
    return {
      tool: 'search_documentation',
      ok: true,
      status: STATUS.PASS,
      query: combined,
      results: docs,
      source: 'developer.mozilla.org',
      untrusted: true,
    };
  } catch (err) {
    return {
      tool: 'search_documentation',
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      query: combined,
      error: redactText(String(err?.message || err)).slice(0, 300),
      untrusted: true,
    };
  }
}

export async function webSearchTool({ query, limit = 5 } = {}, ctx = {}) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return { tool: 'web_search', ok: false, status: STATUS.FAIL, error: 'query required' };
  const max = Math.min(Math.max(Number(limit) || 5, 1), 10);
  // Optional operator-configured search API endpoint (validated through SSRF guard!)
  const customEndpoint = String(process.env.WEB_SEARCH_ENDPOINT || '').trim();
  const targetUrl = customEndpoint
    ? `${customEndpoint}${customEndpoint.includes('?') ? '&' : '?'}q=${encodeURIComponent(q)}`
    : `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
  try {
    const res = await safePublicFetch(targetUrl, { signal: ctx.signal, timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, headers: { Accept: 'application/json' } });
    if (!res.ok) return { tool: 'web_search', ok: false, status: STATUS.NOT_AVAILABLE, query: q, error: `Search endpoint returned HTTP ${res.status}`, untrusted: true };
    const json = JSON.parse(res.body);
    const results = [];
    if (Array.isArray(json?.results)) {
      for (const item of json.results.slice(0, max)) {
        results.push({
          title: redactText(String(item?.title || '')).slice(0, 160),
          url: String(item?.url || '').slice(0, 400),
          snippet: redactText(String(item?.snippet || item?.description || '')).slice(0, 300),
        });
      }
    } else {
      if (json?.AbstractText) {
        results.push({
          title: redactText(String(json.Heading || q)).slice(0, 160),
          url: String(json.AbstractURL || '').slice(0, 400),
          snippet: redactText(String(json.AbstractText)).slice(0, 400),
        });
      }
      const related = Array.isArray(json?.RelatedTopics) ? json.RelatedTopics : [];
      for (const t of related) {
        if (results.length >= max) break;
        if (t?.Text && t?.FirstURL) {
          results.push({
            title: redactText(String(t.Text).split(' - ')[0]).slice(0, 160),
            url: String(t.FirstURL).slice(0, 400),
            snippet: redactText(String(t.Text)).slice(0, 300),
          });
        }
      }
    }
    return {
      tool: 'web_search',
      ok: true,
      status: results.length ? STATUS.PASS : STATUS.WARNING,
      query: q,
      results,
      source: customEndpoint ? 'configured_endpoint' : 'api.duckduckgo.com',
      untrusted: true,
    };
  } catch (err) {
    return {
      tool: 'web_search',
      ok: false,
      status: STATUS.NOT_AVAILABLE,
      query: q,
      error: redactText(String(err?.message || err)).slice(0, 300),
      untrusted: true,
    };
  }
}

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);
const DEFAULT_MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/**
 * SSRF + MIME + size + license/attribution guarded image fetch helper (A13.6).
 * Never fetches unattributed images or private/loopback URLs, and never fabricates offline images.
 */
export async function safeFetchImageAsset({
  url = '',
  license = '',
  attribution = '',
  maxBytes = DEFAULT_MAX_IMAGE_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  resolveSafeUrl = null,
  fetchImpl = globalThis.fetch,
  signal = null,
} = {}) {
  const checked = validatePublicUrl(url);
  if (!checked.ok) {
    return { status: STATUS.NOT_AVAILABLE, ok: false, code: checked.code || 'BLOCKED_URL', message: checked.message || 'Unsafe image URL.' };
  }
  const cleanLicense = String(license || '').trim();
  const cleanAttribution = String(attribution || '').trim();
  if (!cleanLicense || !cleanAttribution) {
    return {
      status: STATUS.NOT_AVAILABLE,
      ok: false,
      code: 'LICENSE_OR_ATTRIBUTION_REQUIRED',
      message: 'Verified license and attribution metadata are required before downloading remote image assets.',
    };
  }
  const safeHost = typeof resolveSafeUrl === 'function'
    ? await resolveSafeUrl(checked.url)
    : await assertSafeEndpointHost(checked.url, { allowPrivateLan: false, isLocalProvider: false });
  if (!safeHost?.ok) {
    return { status: STATUS.NOT_AVAILABLE, ok: false, code: safeHost?.code || 'SSRF_BLOCKED', message: safeHost?.message || 'Blocked image host.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { status: STATUS.NOT_AVAILABLE, ok: false, code: 'FETCH_UNAVAILABLE', message: 'HTTP fetch unavailable.' };
  }
  const { signal: reqSignal, cleanup } = combineSignals(signal, timeoutMs);
  try {
    let status = 0;
    let rawMime = '';
    let contentLength = 0;
    let buf;
    if (fetchImpl === globalThis.fetch && typeof resolveSafeUrl !== 'function') {
      const pinned = await resolvePinnedPublicAddress(checked.url);
      const raw = await pinnedHttpGet(checked.url, pinned, {
        headers: { 'user-agent': USER_AGENT },
        signal: reqSignal,
        maxBytes: maxBytes + 1,
      });
      if (raw.status >= 300 && raw.status < 400) {
        return { status: STATUS.NOT_AVAILABLE, ok: false, code: 'IMAGE_REDIRECT_BLOCKED', message: 'Image redirects are blocked.' };
      }
      status = raw.status;
      if (!raw.ok) {
        return { status: STATUS.NOT_AVAILABLE, ok: false, code: `HTTP_${status}`, message: `Image server returned HTTP ${status}.` };
      }
      rawMime = String(raw.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      contentLength = Number(raw.headers?.get?.('content-length') || 0);
      buf = raw.bodyBuf;
    } else {
      const res = await fetchImpl(checked.url, { redirect: 'error', signal: reqSignal, headers: { 'user-agent': USER_AGENT } });
      if (!res.ok) {
        return { status: STATUS.NOT_AVAILABLE, ok: false, code: `HTTP_${res.status}`, message: `Image server returned HTTP ${res.status}.` };
      }
      rawMime = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      contentLength = Number(res.headers?.get?.('content-length') || 0);
      buf = Buffer.from(await res.arrayBuffer());
    }
    if (!ALLOWED_IMAGE_MIMES.has(rawMime)) {
      return { status: STATUS.NOT_AVAILABLE, ok: false, code: 'INVALID_IMAGE_MIME', message: `Unsupported image content-type: ${rawMime || 'unknown'}` };
    }
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { status: STATUS.NOT_AVAILABLE, ok: false, code: 'IMAGE_TOO_LARGE', message: `Image exceeds max size of ${maxBytes} bytes.` };
    }
    if (!buf.length || buf.length > maxBytes) {
      return {
        status: STATUS.NOT_AVAILABLE,
        ok: false,
        code: !buf.length ? 'EMPTY_IMAGE' : 'IMAGE_TOO_LARGE',
        message: !buf.length ? 'Empty image response.' : `Image exceeds max size of ${maxBytes} bytes.`,
      };
    }
    return {
      status: STATUS.OK || 'OK',
      ok: true,
      url: checked.url,
      mimeType: rawMime,
      bytes: buf.length,
      buffer: buf,
      license: cleanLicense,
      attribution: cleanAttribution,
    };
  } catch (err) {
    return {
      status: STATUS.NOT_AVAILABLE,
      ok: false,
      code: err?.code || 'IMAGE_FETCH_FAILED',
      message: redactText(String(err?.message || err)).slice(0, 240),
    };
  } finally {
    cleanup();
  }
}

export async function runWebResearchTool(action = {}, ctx = {}) {
  const tool = String(action?.tool || '').trim();
  switch (tool) {
    case 'web_search': return webSearchTool(action, ctx);
    case 'web_read': return webReadTool(action, ctx);
    case 'search_package': return searchPackageTool(action, ctx);
    case 'search_documentation': return searchDocumentationTool(action, ctx);
    case 'search_github': return searchGithubTool(action, ctx);
    default: return { tool, ok: false, status: STATUS.FAIL, error: `Unknown web tool: ${tool}` };
  }
}
