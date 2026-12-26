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
 * Perform an SSRF-checked fetch with bounded redirects, size limit, and timeout.
 */
export async function safePublicFetch(rawUrl, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  headers = {},
  signal = null,
  maxBytes = MAX_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('fetch API unavailable in runtime'), { code: 'FETCH_UNAVAILABLE' });
  }
  const bound = combineSignals(signal, Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 1000), 25_000));
  let currentUrl = String(rawUrl || '').trim();
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const pre = validatePublicUrl(currentUrl);
      if (!pre.ok) {
        throw Object.assign(new Error(pre.message), { code: pre.code || 'BLOCKED_URL' });
      }
      await assertSafeEndpointHost(currentUrl, { allowPrivateLan: false, isLocalProvider: false });
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: bound.signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.1',
          ...headers,
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location');
        if (!loc) throw Object.assign(new Error('Redirect without Location header'), { code: 'INVALID_REDIRECT' });
        if (hop === MAX_REDIRECTS) throw Object.assign(new Error('Too many redirects'), { code: 'TOO_MANY_REDIRECTS' });
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      const contentType = String(res.headers?.get?.('content-type') || '');
      const body = await readBoundedText(res, maxBytes);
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
