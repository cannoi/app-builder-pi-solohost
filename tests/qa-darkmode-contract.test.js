import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { acquireSharedBrowser, closeSharedBrowser } from '../src/qa/browser/engine.js';
import { verifyDarkModeInPage, contrastRatio } from '../src/qa/browser/capabilities/theme.js';

function startHtml(t, html) {
  return new Promise((resolve) => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((r) => srv.close(r)));
      resolve(`http://127.0.0.1:${srv.address().port}/`);
    });
  });
}

async function withPage(url, fn) {
  const browser = await acquireSharedBrowser({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return await fn(page);
  } finally {
    await ctx.close().catch(() => {});
  }
}

test.after(async () => {
  await closeSharedBrowser().catch(() => {});
});

test('contrastRatio computes accurate WCAG ratios', () => {
  assert.equal(contrastRatio('rgb(0, 0, 0)', 'rgb(255, 255, 255)'), 21);
  assert.equal(contrastRatio('rgb(255, 255, 255)', 'rgb(255, 255, 255)'), 1);
  assert.ok(contrastRatio('rgb(243, 233, 224)', 'rgb(20, 16, 13)') >= 14);
});

test('Dark mode contract PASSES on valid data-theme + prefers-color-scheme + localStorage + reload persistence', async (t) => {
  const url = await startHtml(t, `<!doctype html><html><head><style>
    :root { --bg: #faf6f1; --fg: #1f1916; }
    :root[data-theme="dark"] { --bg: #14100d; --fg: #f3e9e0; }
    @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #14100d; --fg: #f3e9e0; } }
    body { background: var(--bg); color: var(--fg); font-family: sans-serif; }
    button { background: var(--bg); color: var(--fg); border: 1px solid var(--fg); padding: 8px 12px; }
  </style></head><body>
    <h1>BubbleTea</h1><p>Fresh brewed tea</p>
    <button id="theme-toggle" aria-label="Toggle dark mode">Dark</button>
    <script>
      window.__clickCount = 0;
      const root = document.documentElement;
      const saved = localStorage.getItem('theme');
      if (saved) root.setAttribute('data-theme', saved);
      document.getElementById('theme-toggle').addEventListener('click', () => {
        window.__clickCount += 1;
        const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', next);
        localStorage.setItem('theme', next);
      });
    </script></body></html>`);

  await withPage(url, async (page) => {
    let clicksBeforeReload = 0;
    const res = await verifyDarkModeInPage(page, {
      onBeforeReload: async () => { clicksBeforeReload = await page.evaluate(() => window.__clickCount); },
    });
    assert.equal(clicksBeforeReload, 1, 'toggle must be clicked ONCE (no double-toggle bug)');
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.hasCssRule, true);
    assert.equal(res.domChanged, true);
    assert.equal(res.visualChanged, true);
    assert.equal(res.localStorageSaved, true);
    assert.equal(res.persistedAfterReload, true);
    assert.equal(res.lightContrast.pass, true);
    assert.equal(res.darkContrast.pass, true);
    assert.ok(res.lightContrast.minFound >= 4.5);
    assert.ok(res.darkContrast.minFound >= 4.5);
  });
});

test('Dark mode contract FAILS when theme does not persist after page.reload()', async (t) => {
  const url = await startHtml(t, `<!doctype html><html><head><style>
    body { background: #ffffff; color: #111111; }
    :root[data-theme="dark"] body { background: #121212; color: #f5f5f5; }
  </style></head><body>
    <h1>No Persist</h1>
    <button id="theme-toggle" aria-label="Toggle dark mode">Dark</button>
    <script>
      document.getElementById('theme-toggle').addEventListener('click', () => {
        document.documentElement.setAttribute('data-theme', 'dark');
      });
    </script></body></html>`);

  await withPage(url, async (page) => {
    const res = await verifyDarkModeInPage(page);
    assert.equal(res.ok, false);
    assert.equal(res.persistedAfterReload, false);
    assert.match(res.reason, /persist/i);
  });
});

test('Dark mode contract FAILS when dark text contrast is below 4.5:1', async (t) => {
  const url = await startHtml(t, `<!doctype html><html><head><style>
    body { background: #ffffff; color: #111111; }
    :root[data-theme="dark"] body { background: #1c1c1c; color: #3a3a3a; }
  </style></head><body>
    <h1>Low Contrast</h1>
    <button id="theme-toggle" aria-label="Toggle dark mode">Dark</button>
    <script>
      const s = localStorage.getItem('theme');
      if (s) document.documentElement.setAttribute('data-theme', s);
      document.getElementById('theme-toggle').addEventListener('click', () => {
        document.documentElement.setAttribute('data-theme', 'dark');
        localStorage.setItem('theme', 'dark');
      });
    </script></body></html>`);

  await withPage(url, async (page) => {
    const res = await verifyDarkModeInPage(page);
    assert.equal(res.ok, false);
    assert.equal(res.darkContrast.pass, false);
    assert.match(res.reason, /contrast/i);
  });
});

test('Dark mode contract FAILS when toggle button is missing or cancels itself (double-toggle bug)', async (t) => {
  const noBtnUrl = await startHtml(t, '<!doctype html><html><body style="background:#fff;color:#111"><h1>Plain</h1></body></html>');
  await withPage(noBtnUrl, async (page) => {
    const res = await verifyDarkModeInPage(page);
    assert.equal(res.ok, false);
    assert.equal(res.toggleFound, false);
  });

  const doubleUrl = await startHtml(t, `<!doctype html><html><head><style>
    body { background: #fff; color: #111; }
    :root[data-theme="dark"] body { background: #111; color: #fff; }
  </style></head><body>
    <h1>Double</h1>
    <button id="theme-toggle" aria-label="Toggle dark mode">Dark</button>
    <script>
      const flip = () => {
        const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
      };
      const b = document.getElementById('theme-toggle');
      b.addEventListener('click', () => flip());
      b.addEventListener('click', () => flip());
    </script></body></html>`);
  await withPage(doubleUrl, async (page) => {
    const res = await verifyDarkModeInPage(page);
    assert.equal(res.ok, false);
    assert.equal(res.visualChanged, false);
  });
});
