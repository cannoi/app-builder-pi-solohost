/**
 * Lightweight runtime probe (no Chromium). Starts the app entry briefly, hits /health
 * and basic commerce APIs, verifies order total server-side when possible.
 * v1.24.7
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function req(port, method, urlPath, body = null) {
  return new Promise((resolve) => {
    const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      timeout: 4000,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, error: String(e.message || e) }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
    if (data) r.write(data);
    r.end();
  });
}

async function findEntry(sourceDir) {
  for (const rel of ['src/server.js', 'server.js', 'src/index.js', 'index.js']) {
    try {
      await fs.access(path.join(sourceDir, rel));
      return rel;
    } catch { /* next */ }
  }
  return null;
}

function lineTotal(items = []) {
  return (items || []).reduce((sum, it) => {
    const price = Number(it.price ?? it.unitPrice ?? 0);
    const qty = Number(it.qty ?? it.quantity ?? 1);
    return sum + (Number.isFinite(price * qty) ? price * qty : 0);
  }, 0);
}

/**
 * @returns {Promise<{ok:boolean, healthOk:boolean, orderOk:boolean|null, totalOk:boolean|null, errors:string[], summary:string, status:string}>}
 */
export async function runRuntimeProbe(sourceDir, { timeoutMs = 12000, idea = '' } = {}) {
  const errors = [];
  const entry = await findEntry(sourceDir);
  if (!entry) {
    return {
      ok: false, healthOk: false, orderOk: null, totalOk: null,
      errors: ['no_entry'], summary: 'No server entry found', status: 'FAIL',
    };
  }

  const port = await freePort();
  let child = null;
  let healthOk = false;
  let orderOk = null;
  let totalOk = null;

  try {
    const { recordServerSpawn } = await import('../qa/cost-tracker.js').catch(() => ({}));
    recordServerSpawn?.('quality/runtime-probe');
    child = spawn(process.execPath, [entry], {
      cwd: sourceDir,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', BIND: '127.0.0.1', NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const deadline = Date.now() + Math.min(timeoutMs, 10000);
    while (Date.now() < deadline) {
      const h = await req(port, 'GET', '/health');
      if (h.status >= 200 && h.status < 500) {
        healthOk = h.status < 400 && (h.json?.ok !== false);
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!healthOk) errors.push('health_failed');

    // Discover products path
    let products = null;
    for (const p of ['/api/products', '/api/items', '/api/menu']) {
      const g = await req(port, 'GET', p);
      if (g.status === 200 && g.json) {
        products = g.json.products || g.json.items || g.json.menu || (Array.isArray(g.json) ? g.json : null);
        if (products?.length) break;
      }
    }

    const commerce = /\b(shop|cart|order|menu|boba|tea|store)\b/i.test(idea);
    if (products?.length || commerce) {
      const sample = Array.isArray(products) && products[0]
        ? {
          id: products[0].id || '1',
          name: products[0].name || 'Item',
          price: Number(products[0].price || 5),
          qty: 2,
        }
        : { id: '1', name: 'Test', price: 5.5, qty: 2 };
      const expected = lineTotal([sample]);
      const post = await req(port, 'POST', '/api/orders', {
        customer: 'Probe',
        items: [sample],
        // intentionally omit total — server must compute
      });
      if (post.status >= 200 && post.status < 300) {
        orderOk = true;
        const got = Number(post.json?.order?.total ?? post.json?.total ?? NaN);
        if (Number.isFinite(got) && expected > 0) {
          totalOk = Math.abs(got - expected) < 0.02;
          if (!totalOk) errors.push(`order_total_mismatch expected=${expected} got=${got}`);
        } else if (post.json?.order?.total === '0.00' || post.json?.order?.total === 0 || post.json?.total === '0.00') {
          totalOk = false;
          errors.push('order_total_zero_without_server_compute');
        }
      } else if (post.status === 404) {
        orderOk = false;
        if (commerce) errors.push('orders_api_missing');
      } else {
        orderOk = false;
        errors.push(`orders_post_${post.status || 'err'}`);
      }
    }

    const ok = healthOk && !errors.some((e) => /order_total|orders_api_missing|health_failed/.test(e));
    return {
      ok,
      healthOk,
      orderOk,
      totalOk,
      errors,
      summary: ok
        ? (totalOk === true ? 'Health OK; order total verified server-side' : 'Health OK')
        : `Probe issues: ${errors.join(', ') || 'unknown'}`,
      status: ok ? 'PASSED' : 'FAILED',
    };
  } catch (err) {
    errors.push(String(err.message || err));
    return {
      ok: false, healthOk, orderOk, totalOk, errors,
      summary: `Probe error: ${errors[0]}`, status: 'FAIL',
    };
  } finally {
    try { child?.kill('SIGTERM'); } catch { /* ignore */ }
  }
}

export const probeRuntime = runRuntimeProbe;
export default { runRuntimeProbe, probeRuntime };
