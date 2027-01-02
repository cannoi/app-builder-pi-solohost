import dns from 'node:dns/promises';
import net from 'node:net';

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '169.254.169.254',
  '100.100.100.200',
  'fd00:ec2::254',
]);

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === 'localhost.localdomain';
}

function isPrivateIpv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  return false;
}

function isBlockedIpv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 100 && b === 100 && parts[2] === 100 && parts[3] === 200) return true; // Alibaba metadata
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(ip) {
  const h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '::1') return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true; // ULA
  if (h.startsWith('::ffff:')) return isPrivateIpv4(h.slice(7));
  return false;
}

function isBlockedIpv6(ip) {
  const h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '::' || h === '0:0:0:0:0:0:0:0') return true;
  if (h.startsWith('fe80:') || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true; // link-local
  if (h === 'fd00:ec2::254') return true; // AWS IMDS IPv6
  if (h.startsWith('::ffff:')) return isBlockedIpv4(h.slice(7));
  return false;
}

export function isLocalOrPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopbackHost(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h === 'personal-ai-hub' || h === 'host.docker.internal') return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) return isPrivateIpv4(h);
  if (ipVer === 6) return isPrivateIpv6(h);
  return false;
}

/**
 * Validate an AI provider base URL before saving or calling it.
 * - Defaults to requiring HTTPS for remote endpoints.
 * - Allows HTTP only for localhost or explicitly confirmed private LAN/local hosts.
 * - Always blocks non-http(s) schemes, embedded credentials, link-local, and cloud metadata endpoints.
 */
export function validateBaseUrl(rawUrl, { allowPrivateLan = false, isLocalProvider = false } = {}) {
  const text = String(rawUrl || '').trim();
  if (!text) return { ok: false, code: 'EMPTY_URL', message: 'Endpoint URL is required.' };
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: 'Endpoint URL is not a valid web address.' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    return { ok: false, code: 'INVALID_SCHEME', message: 'Only HTTPS (or local HTTP) endpoint URLs are allowed.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'EMBEDDED_CREDENTIALS', message: 'Remove username or password from the endpoint URL.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, code: 'INVALID_HOST', message: 'Endpoint URL must include a valid host.' };
  }
  if (METADATA_HOSTS.has(host)) {
    return { ok: false, code: 'BLOCKED_HOST', message: 'This address is blocked for safety.' };
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4 && isBlockedIpv4(host)) {
    return { ok: false, code: 'BLOCKED_ADDRESS', message: 'Link-local or reserved IP addresses are not allowed.' };
  }
  if (ipVer === 6 && isBlockedIpv6(host)) {
    return { ok: false, code: 'BLOCKED_ADDRESS', message: 'Link-local or reserved IP addresses are not allowed.' };
  }
  const loopback = isLoopbackHost(host);
  const localOrLan = isLocalOrPrivateHost(host);
  if (proto === 'http:') {
    if (!loopback && !(isLocalProvider && localOrLan) && !(allowPrivateLan && localOrLan)) {
      return {
        ok: false,
        code: 'HTTPS_REQUIRED',
        message: 'Use HTTPS for remote endpoints. HTTP is only allowed for local devices after confirmation.',
        requiresLanConfirm: localOrLan,
      };
    }
  }
  if (!loopback && localOrLan && !isLocalProvider && !allowPrivateLan) {
    return {
      ok: false,
      code: 'LAN_CONFIRM_REQUIRED',
      message: 'Confirm that you trust this local network address before connecting.',
      requiresLanConfirm: true,
    };
  }
  return {
    ok: true,
    url: parsed.toString().replace(/\/+$/, ''),
    hostname: host,
    protocol: proto,
    isLocal: loopback || localOrLan,
  };
}

/**
 * Resolve a remote hostname and verify it does not point to blocked link-local/metadata
 * or unexpected private addresses (basic protection against host rebinding).
 */
export async function assertSafeEndpointHost(rawUrl, { allowPrivateLan = false, isLocalProvider = false } = {}) {
  const checked = validateBaseUrl(rawUrl, { allowPrivateLan, isLocalProvider });
  if (!checked.ok) {
    throw Object.assign(new Error(checked.message), { code: checked.code, requiresLanConfirm: !!checked.requiresLanConfirm });
  }
  if (net.isIP(checked.hostname) || isLoopbackHost(checked.hostname)) {
    return checked;
  }
  if (isLocalProvider && checked.isLocal) {
    return checked;
  }
  let records = [];
  try {
    records = await dns.lookup(checked.hostname, { all: true, verbatim: true });
  } catch {
    // Allow offline/unit-test or temporary DNS failures to surface through normal fetch error handling.
    return checked;
  }
  for (const rec of records) {
    const addr = String(rec.address || '');
    if (rec.family === 4 && isBlockedIpv4(addr)) {
      throw Object.assign(new Error('Endpoint host resolves to a blocked address.'), { code: 'BLOCKED_ADDRESS' });
    }
    if (rec.family === 6 && isBlockedIpv6(addr)) {
      throw Object.assign(new Error('Endpoint host resolves to a blocked address.'), { code: 'BLOCKED_ADDRESS' });
    }
    if (!allowPrivateLan && !isLocalProvider) {
      if ((rec.family === 4 && isPrivateIpv4(addr)) || (rec.family === 6 && isPrivateIpv6(addr))) {
        throw Object.assign(new Error('Remote endpoint resolves to a private network address. Enable local network confirmation if intended.'), { code: 'LAN_CONFIRM_REQUIRED', requiresLanConfirm: true });
      }
    }
  }
  return checked;
}

/**
 * True only when a connection explicitly targets Personal AI Hub (never send X-Personal-AI-Key to third-party APIs).
 */
export function isPersonalAiHubEndpoint(baseUrl, { isPersonalAiHub = false, provider = '' } = {}) {
  if (isPersonalAiHub === true) return true;
  if (String(provider || '').toLowerCase() === 'personal-ai-hub') return true;
  try {
    const u = new URL(String(baseUrl || ''));
    const h = u.hostname.toLowerCase();
    return h === 'personal-ai-hub' || h.endsWith('.personal-ai-hub');
  } catch {
    return false;
  }
}
