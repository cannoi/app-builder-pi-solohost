/**
 * Backend foundation checks for generated apps (v1.24.7).
 * Goal: real SoloHost apps need durable data + honest order totals — not RAM-only demos.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

async function readMaybe(root, rel) {
  try {
    return await fs.readFile(path.join(root, rel), 'utf8');
  } catch {
    return '';
  }
}

function collectServerSources(files, texts) {
  let blob = '';
  for (const rel of files) {
    if (/^(?:src\/)?(?:server|app|index|main)\.js$/i.test(rel) || /^src\/.*server.*\.js$/i.test(rel)) {
      blob += `\n${texts[rel] || ''}`;
    }
  }
  if (!blob) {
    for (const rel of files) {
      if (/\.js$/i.test(rel) && /src\//i.test(rel) && !/node_modules|test/i.test(rel)) {
        blob += `\n${texts[rel] || ''}`;
      }
    }
  }
  return blob;
}

/** Detect pure in-memory store without durable write path. */
export function detectInMemoryBackend(serverSource = '') {
  const s = String(serverSource || '');
  const hasMemArrays = /\blet\s+(items|orders|products|menu|cart|finances|inventory|staff|users|notes|tasks)\s*=\s*\[/i.test(s)
    || /\bconst\s+(items|orders|products|menu)\s*=\s*\[/i.test(s)
    || /\b(globalThis|global)\.\w+\s*=\s*\[\]/.test(s);
  const hasPersist = /writeFileSync|writeFile\s*\(|appendFile\s*\(|better-sqlite|node:sqlite|CREATE TABLE|INSERT INTO|leveldown|\.put\s*\(|fs\.promises\.writeFile/i.test(s);
  const mutatesMem = /\.(push|unshift|splice)\s*\(/.test(s);
  return {
    inMemoryOnly: Boolean(hasMemArrays && mutatesMem && !hasPersist),
    hasPersist,
    hasMemArrays,
  };
}

/**
 * Commerce apps must compute order total on the server from line items when client omits/zeroes total.
 * Flag when POST /api/orders (or similar) assigns total from body only without summing items.
 */
export function detectWeakOrderTotal(serverSource = '') {
  const s = String(serverSource || '');
  const hasOrdersApi = /\/api\/orders|pathname\s*===\s*['"]\/api\/orders['"]/i.test(s);
  if (!hasOrdersApi) return { weak: false, reason: null };
  const computes = /total\s*[:=][^=]*items[\s\S]{0,160}(reduce|for\s*\(|map\s*\()/i.test(s)
    || /lineTotal|subtotal|qty\s*\*\s*|price\s*\*\s*|Number\([^)]*price/i.test(s);
  // total: body.total || '0.00' or total: data.total || 0
  const trustsBody = /total\s*[:=]\s*(?:body|data)\.total\b/i.test(s)
    || /total\s*[:=]\s*[\w.]*total\s*\|\|/i.test(s);
  if (hasOrdersApi && trustsBody && !computes) {
    return { weak: true, reason: 'order_total_trusts_client' };
  }
  // Also weak if order object sets total to string zero default without summing
  if (hasOrdersApi && /total\s*:\s*['"]0(?:\.0+)?['"]/i.test(s) && !computes) {
    return { weak: true, reason: 'order_total_default_zero' };
  }
  return { weak: false, reason: null };
}

/** Idea/domain looks like commerce / POS / shop. */
export function looksLikeCommerceIdea(idea = '') {
  return /(?<![\p{L}\p{N}_])(shop|store|cart|menu|order|orders|checkout|pos|inventory|catalog|product|products|boba|tea|cafe|restaurant|bán|giỏ|đơn hàng|thực đơn|cửa hàng)(?![\p{L}\p{N}_])/iu.test(String(idea || ''));
}

/**
 * Analyze source tree for backend foundation issues.
 * @returns {{ ok: boolean, issues: string[], details: object }}
 */
export async function analyzeBackendFoundation(sourceDir, { idea = '' } = {}) {
  const issues = [];
  const details = {};
  let files = [];
  try {
    const { listFiles } = await import('../utils/fsx.js');
    files = (await listFiles(sourceDir)).filter((f) => !/(^|\/)(node_modules\/|\.git\/)/.test(f));
  } catch {
    files = [];
  }
  const texts = {};
  for (const rel of files.slice(0, 80)) {
    if (/\.(js|mjs|cjs|ts)$/i.test(rel)) texts[rel] = (await readMaybe(sourceDir, rel)).slice(0, 120000);
  }
  const server = collectServerSources(files, texts);
  details.serverChars = server.length;

  const mem = detectInMemoryBackend(server);
  details.memory = mem;
  if (mem.inMemoryOnly) issues.push('data_in_memory_only');

  const commerce = looksLikeCommerceIdea(idea);
  details.commerce = commerce;
  if (commerce) {
    const weak = detectWeakOrderTotal(server);
    details.orderTotal = weak;
    if (weak.weak) issues.push('order_total_not_server_side');
    if (mem.inMemoryOnly) issues.push('commerce_no_durable_store');
  }

  return {
    ok: issues.length === 0,
    issues: [...new Set(issues)],
    details,
  };
}

/**
 * Deterministic branding sync: package.json name, compose image slug hint, config title.
 * Safe, no AI. Does not invent GHCR owner.
 */
export async function syncAppBranding(sourceDir, { name = '', slug = '' } = {}) {
  const changed = [];
  const appName = String(name || '').trim();
  const appSlug = String(slug || appName).trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || 'app';

  // package.json
  try {
    const pkgPath = path.join(sourceDir, 'package.json');
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
    if (pkg.name && /^std-|^template-|^shop-starter/i.test(pkg.name) || pkg.name === 'std-ecommerce-marketplace') {
      pkg.name = appSlug;
      await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
      changed.push('package.json');
    } else if (appSlug && pkg.name !== appSlug && /^std-/i.test(String(pkg.name || ''))) {
      pkg.name = appSlug;
      await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
      changed.push('package.json');
    }
  } catch { /* optional */ }

  // config_options.yml title if still Shop Starter / template
  try {
    const cfgPath = path.join(sourceDir, 'config_options.yml');
    let cfg = await fs.readFile(cfgPath, 'utf8');
    if (/^title:\s*["']?(Shop Starter|std-|Template)/im.test(cfg) && appName) {
      cfg = cfg.replace(/^title:\s*.*$/m, `title: ${JSON.stringify(appName)}`);
      await fs.writeFile(cfgPath, cfg);
      changed.push('config_options.yml');
    }
  } catch { /* optional */ }

  // docker-compose image placeholder OWNER/std-* → keep OWNER but fix image name segment when std-ecommerce
  try {
    const composePath = path.join(sourceDir, 'docker-compose.yml');
    let compose = await fs.readFile(composePath, 'utf8');
    if (/std-ecommerce-marketplace|std-shop/i.test(compose) && appSlug) {
      compose = compose.replace(/std-ecommerce-marketplace/g, appSlug).replace(/std-shop[a-z0-9-]*/gi, appSlug);
      await fs.writeFile(composePath, compose);
      changed.push('docker-compose.yml');
    }
  } catch { /* optional */ }

  // Stamp builder template if present
  try {
    const metaPath = path.join(sourceDir, '.builder-template.json');
    const raw = await fs.readFile(metaPath, 'utf8');
    const meta = JSON.parse(raw);
    let dirty = false;
    if (changed.length && meta.brandingSynced !== true) {
      meta.brandingSynced = true;
      meta.brandingSyncedAt = new Date().toISOString();
      dirty = true;
    }
    if (dirty) await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  } catch { /* optional */ }

  return { changed, appSlug };
}

/**
 * After AI touches application files, clear originalTemplateUntouched.
 */
export async function stampTemplateCustomized(sourceDir, { reason = 'files_changed' } = {}) {
  try {
    const metaPath = path.join(sourceDir, '.builder-template.json');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    meta.originalTemplateUntouched = false;
    meta.appCustomized = true;
    meta.customizedAt = new Date().toISOString();
    meta.customizeReason = String(reason).slice(0, 200);
    await fs.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

export default {
  detectInMemoryBackend,
  detectWeakOrderTotal,
  looksLikeCommerceIdea,
  analyzeBackendFoundation,
  syncAppBranding,
  stampTemplateCustomized,
};
