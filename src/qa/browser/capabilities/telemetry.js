/**
 * Unified Browser QA Capability — Network, Console, PageError & Resource Telemetry (Section 3.4).
 */
import { classifyIssueSeverity } from '../../evidence.js';

export function inferResourceType(url = '', isApi = false) {
  if (isApi) return 'xhr';
  const clean = String(url || '').split('#')[0].split('?')[0].toLowerCase();
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/.test(clean)) return 'image';
  if (/\.(?:woff2?|ttf|otf|eot)$/.test(clean)) return 'font';
  if (/\.(?:mp4|webm|ogg|mp3|wav)$/.test(clean)) return 'media';
  if (/\.(?:m?js|cjs)$/.test(clean)) return 'script';
  if (/\.css$/.test(clean)) return 'stylesheet';
  return 'other';
}

export function isSameOrigin(url = '', baseUrl = '') {
  try {
    return new URL(url, baseUrl).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

export function isBenignConsoleResourceError(msg = '') {
  const text = String(msg || '');
  if (!/^Failed to load resource\b/i.test(text)) return false;
  return /\bstatus of (404|403)\b/i.test(text);
}

export function isBuilderProbeConsoleError(txt = '') {
  const s = String(txt || '');
  if (!/(?:example\.com|www\.google\.com|google\.com)/i.test(s)) return false;
  return /(?:Content Security Policy|violates|Refused to connect|Fetch API cannot load|net::ERR_|Failed to fetch)/i.test(s);
}

const AUTH_PROBE_PATH_RE = /\/api\/(?:[^/]+\/)*(?:auth|session|sessions|me|whoami|profile|account|accounts|admin|settings?|config|preferences|token|tokens|permissions?|roles?|notifications?|billing|keys?|secrets?|dashboard|private|protected|login|signin|verify)(?:\/|$|\?)/i;

export function isUnauthenticatedAuthProbe(req = {}) {
  if (!req || !req.isApi) return false;
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const status = Number(req.status || 0);
  if (status === 401) return true;
  if (status === 403) {
    const url = String(req.url || '').split('#')[0];
    return AUTH_PROBE_PATH_RE.test(url);
  }
  return false;
}

export function isOptionalAssetRequest(req = {}) {
  if (!req || req.isApi) return false;
  const status = Number(req.status || 0);
  if (status !== 404 && status !== 403) return false;
  const url = String(req.url || '').split('#')[0].split('?')[0].toLowerCase();
  if (/favicon\.ico$|apple-touch-icon|site\.webmanifest$|manifest\.json$|robots\.txt$|sitemap\.xml$|\/sw\.js$|service-worker|browserconfig\.xml$|made-by\.png$|\.map$/i.test(url)) {
    return true;
  }
  const rt = String(req.resourceType || inferResourceType(req.url, req.isApi)).toLowerCase();
  return rt === 'image' || rt === 'font' || rt === 'media' || rt === 'other';
}

export function attachTelemetryCollectors(page, baseUrl = '') {
  const state = {
    pageErrors: [],
    consoleErrors: [],
    consoleWarnings: [],
    dialogs: [],
    failedRequests: [],
    thirdPartyFailures: [],
    actionApiHits: [],
    pendingApiChecks: [],
    reloadActive: false,
    probingInternet: false,
    succeededRequests: new WeakSet(),
  };

  if (typeof page?.on !== 'function') {
    return {
      state,
      setReloadActive(v) { state.reloadActive = Boolean(v); },
      setProbingInternet(v) { state.probingInternet = Boolean(v); },
      async flush() {},
    };
  }

  page.on('pageerror', (err) => {
    const msg = String(err?.message || err || '').trim();
    if (msg) state.pageErrors.push(msg.slice(0, 300));
  });

  page.on('dialog', async (d) => {
    try {
      state.dialogs.push({ type: d.type?.() || 'alert', message: String(d.message?.() || '').slice(0, 120) });
      await d.dismiss?.().catch(() => {});
    } catch {}
  });

  page.on('console', (msg) => {
    try {
      const typ = msg?.type?.();
      const txt = String(msg?.text?.() || '').trim();
      if (!txt) return;
      if (typ === 'warning') {
        state.consoleWarnings.push(txt.slice(0, 240));
        return;
      }
      if (typ === 'error') {
        if (
          state.probingInternet
          || /favicon\.ico|apple-touch-icon|manifest\.json|robots\.txt|site\.webmanifest/i.test(txt)
          || isBuilderProbeConsoleError(txt)
        ) {
          return;
        }
        state.consoleErrors.push(txt.slice(0, 300));
      }
    } catch {}
  });

  page.on('requestfailed', (req) => {
    try {
      const url = String(req?.url?.() || '');
      if (!url || /favicon\.ico|apple-touch-icon|manifest\.json|robots\.txt|site\.webmanifest|example\.com|google\.com|gstatic\.com/i.test(url)) return;
      const errText = String(req?.failure?.()?.errorText || 'requestfailed').slice(0, 120);
      if (state.succeededRequests.has(req)) return;
      if (state.reloadActive && /ERR_ABORTED/i.test(errText)) return;
      const sameOrg = baseUrl ? isSameOrigin(url, baseUrl) : true;
      const isApi = sameOrg && /\/api\//i.test(url);
      const resourceType = String(req?.resourceType?.() || inferResourceType(url, isApi));
      const item = {
        url: url.slice(0, 200),
        method: String(req?.method?.() || 'GET'),
        status: 0,
        error: errText,
        isApi,
        thirdParty: !sameOrg,
        resourceType,
      };
      if (!sameOrg) {
        state.thirdPartyFailures.push(item);
      } else {
        state.failedRequests.push(item);
      }
    } catch {}
  });

  page.on('response', (res) => {
    try {
      const status = Number(res?.status?.() || 0);
      const url = String(res?.url?.() || '');
      const reqObj = res?.request?.();
      const sameOrg = baseUrl ? isSameOrigin(url, baseUrl) : true;
      const isApi = sameOrg && /\/api\//i.test(url);
      if (reqObj && status > 0 && status < 400) state.succeededRequests.add(reqObj);
      const method = String(reqObj?.method?.() || 'GET');
      const resourceType = String(reqObj?.resourceType?.() || inferResourceType(url, isApi));
      let ct = '';
      try {
        const rawHdrs = typeof res?.headers === 'function' ? res.headers() : res?.headers;
        ct = String(typeof rawHdrs?.get === 'function' ? rawHdrs.get('content-type') : (rawHdrs?.['content-type'] || '')).toLowerCase();
      } catch {}

      let hit = null;
      if (isApi) {
        hit = {
          url: url.slice(0, 200),
          method,
          status,
          ok: status >= 200 && status < 400,
          contentType: ct,
          validJson: null,
          jsonError: null,
        };
        state.actionApiHits.push(hit);
      }

      if (status >= 400 && url && !/favicon\.ico|apple-touch-icon|manifest\.json|robots\.txt|site\.webmanifest|example\.com|google\.com|gstatic\.com/i.test(url)) {
        const entry = {
          url: url.slice(0, 200),
          method,
          status,
          error: `HTTP ${status}`,
          isApi,
          thirdParty: !sameOrg,
          resourceType,
        };
        if (!sameOrg) {
          state.thirdPartyFailures.push(entry);
        } else {
          state.failedRequests.push(entry);
        }
      } else if (hit && ct.includes('application/json') && status >= 200 && status < 400 && status !== 204 && status !== 304 && typeof res?.text === 'function') {
        state.pendingApiChecks.push(
          Promise.resolve(res.text()).then((body) => {
            const trimmed = String(body || '').trim();
            if (!trimmed) { hit.validJson = true; return; }
            try {
              JSON.parse(trimmed);
              hit.validJson = true;
            } catch (parseErr) {
              hit.validJson = false;
              hit.ok = false;
              hit.jsonError = String(parseErr?.message || 'Invalid JSON').slice(0, 120);
              state.failedRequests.push({
                url: url.slice(0, 200),
                method,
                status,
                error: `Invalid JSON: ${hit.jsonError}`,
                isApi: true,
                thirdParty: false,
                resourceType: 'xhr',
              });
            }
          }).catch(() => {}),
        );
      }
    } catch {}
  });

  return {
    state,
    setReloadActive(v) { state.reloadActive = Boolean(v); },
    setProbingInternet(v) { state.probingInternet = Boolean(v); },
    async flush(waitMs = 900) {
      if (state.pendingApiChecks.length) {
        await Promise.race([Promise.allSettled(state.pendingApiChecks), new Promise((r) => setTimeout(r, waitMs))]);
      }
    },
    summarize() {
      const assetWarnings = state.failedRequests.filter((r) => isOptionalAssetRequest(r));
      const authWarnings = state.failedRequests.filter((r) => !isOptionalAssetRequest(r) && isUnauthenticatedAuthProbe(r));
      const criticalRequests = state.failedRequests.filter((r) => !isOptionalAssetRequest(r) && !isUnauthenticatedAuthProbe(r));
      const classifiedThirdParty = state.thirdPartyFailures.map((r) => ({
        ...r,
        classification: classifyIssueSeverity({ kind: 'third_party_asset', thirdParty: true, status: r.status, url: r.url }),
      }));
      const blockingConsoleErrors = state.consoleErrors.filter((msg) => {
        if (isBenignConsoleResourceError(msg)) return false;
        if (/^Failed to load resource\b/i.test(msg) && /\bstatus of (404|403)\b/i.test(msg)) return false;
        if (authWarnings.length > 0 && /^Failed to load resource\b/i.test(msg) && /\bstatus of 401\b/i.test(msg)) return false;
        if ((criticalRequests.length > 0 || assetWarnings.length > 0 || authWarnings.length > 0 || classifiedThirdParty.length > 0) && /^Failed to load resource\b/i.test(msg)) return false;
        return true;
      });
      return {
        pageErrors: [...state.pageErrors],
        consoleErrors: blockingConsoleErrors,
        rawConsoleErrors: [...state.consoleErrors],
        consoleWarnings: [...state.consoleWarnings],
        failedRequests: [...state.failedRequests],
        criticalRequests,
        assetWarnings,
        authWarnings,
        thirdPartyFailures: classifiedThirdParty,
        actionApiHits: [...state.actionApiHits],
        dialogs: [...state.dialogs],
      };
    },
  };
}

export default {
  inferResourceType,
  isSameOrigin,
  isBenignConsoleResourceError,
  isBuilderProbeConsoleError,
  isUnauthenticatedAuthProbe,
  isOptionalAssetRequest,
  attachTelemetryCollectors,
};
