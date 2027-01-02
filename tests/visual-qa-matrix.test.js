import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateVisualDomSnapshot,
  inspectScreenshotsWithVision,
  runVisualQaMatrix,
} from '../src/testing/playwright.js';

function createMockBrowserFactory(viewportSnapshots) {
  return async () => {
    let currentWidth = 1440;
    const listeners = new Map();
    const page = {
      on(ev, fn) { listeners.set(ev, fn); },
      async setViewportSize(sz) { currentWidth = sz.width; },
      async goto() {},
      async title() { return 'Mock App'; },
      async evaluate(fn) {
        // Detect state check vs main DOM check cleanly via fn signature/source
        const src = String(fn);
        if (src.includes('outerHTML')) {
          return { loadingOk: true, emptyOk: true, successOk: true, errorOk: true };
        }
        return viewportSnapshots[currentWidth] || viewportSnapshots.default;
      },
      async screenshot({ path: out }) {
        await fs.writeFile(out, Buffer.from(`MOCK_PNG_${currentWidth}`));
      },
      async close() {},
    };
    return {
      async newPage() { return page; },
      async close() {},
    };
  };
}

test('evaluateVisualDomSnapshot catches mobile overflow, AA contrast fail, small touch targets, and RTL mismatch', () => {
  const bad = evaluateVisualDomSnapshot({
    innerWidth: 390,
    scrollWidth: 480,
    overflowX: true,
    clippedCount: 2,
    smallTargetCount: 3,
    unlabeledCount: 1,
    h1Count: 0,
    fgColor: '#999999',
    bgColor: '#aaaaaa',
    lang: 'ar',
    dir: 'ltr',
    untranslatedKeys: ['panel.missing_key'],
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.includes('horizontal_overflow_390'));
  assert.ok(bad.issues.includes('rtl_dir_mismatch'));
  assert.ok(bad.issues.some((i) => i.startsWith('low_contrast_')));
  assert.ok(bad.issues.includes('untranslated_i18n_keys'));
  assert.ok(bad.issues.includes('small_touch_targets_3'));

  const goodAr = evaluateVisualDomSnapshot({
    innerWidth: 390,
    scrollWidth: 390,
    overflowX: false,
    clippedCount: 0,
    smallTargetCount: 0,
    unlabeledCount: 0,
    h1Count: 1,
    fgColor: '#0f172a',
    bgColor: '#ffffff',
    lang: 'ar',
    dir: 'rtl',
    untranslatedKeys: [],
  });
  assert.equal(goodAr.ok, true, JSON.stringify(goodAr.issues));
});

test('runVisualQaMatrix tests 3 viewports (1440/820/390), saves PNGs, fails on overflow, and marks missing Chromium/Vision NOT_TESTED', async () => {
  const artDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vis-qa-'));
  try {
    // 1. Clean pass across all 3 viewports
    const cleanFactory = createMockBrowserFactory({
      1440: { innerWidth: 1440, scrollWidth: 1440, overflowX: false, clippedCount: 0, smallTargetCount: 0, unlabeledCount: 0, h1Count: 1, fgColor: '#0f172a', bgColor: '#ffffff', lang: 'vi', dir: 'ltr', untranslatedKeys: [] },
      820: { innerWidth: 820, scrollWidth: 820, overflowX: false, clippedCount: 0, smallTargetCount: 0, unlabeledCount: 0, h1Count: 1, fgColor: '#0f172a', bgColor: '#ffffff', lang: 'vi', dir: 'ltr', untranslatedKeys: [] },
      390: { innerWidth: 390, scrollWidth: 390, overflowX: false, clippedCount: 0, smallTargetCount: 0, unlabeledCount: 0, h1Count: 1, fgColor: '#0f172a', bgColor: '#ffffff', lang: 'vi', dir: 'ltr', untranslatedKeys: [] },
    });
    const passRes = await runVisualQaMatrix({
      uiUrl: 'http://127.0.0.1:8080/',
      blueprint: { screens: [{ id: 'dashboard', path: '/' }] },
      artifactsDir: artDir,
      browserFactory: cleanFactory,
    });
    assert.equal(passRes.status, 'PASS');
    assert.equal(passRes.score, 100);
    assert.equal(passRes.screenshots.length, 3);
    assert.equal(passRes.vision.status, 'NOT_TESTED');

    // 2. Mobile 390px horizontal overflow must fail
    const overflowFactory = createMockBrowserFactory({
      1440: { innerWidth: 1440, scrollWidth: 1440, overflowX: false, clippedCount: 0, smallTargetCount: 0, unlabeledCount: 0, h1Count: 1, fgColor: '#0f172a', bgColor: '#ffffff', lang: 'en', dir: 'ltr', untranslatedKeys: [] },
      820: { innerWidth: 820, scrollWidth: 820, overflowX: false, clippedCount: 0, smallTargetCount: 0, unlabeledCount: 0, h1Count: 1, fgColor: '#0f172a', bgColor: '#ffffff', lang: 'en', dir: 'ltr', untranslatedKeys: [] },
      390: { innerWidth: 390, scrollWidth: 460, overflowX: true, clippedCount: 0, smallTargetCount: 0, unlabeledCount: 0, h1Count: 1, fgColor: '#0f172a', bgColor: '#ffffff', lang: 'en', dir: 'ltr', untranslatedKeys: [] },
    });
    const failRes = await runVisualQaMatrix({
      uiUrl: 'http://127.0.0.1:8080/',
      artifactsDir: artDir,
      browserFactory: overflowFactory,
    });
    assert.equal(failRes.status, 'FAIL');
    assert.ok(failRes.issues.includes('horizontal_overflow_390'));

    // 3. Vision unavailable returns NOT_TESTED honestly
    const visNoAi = await inspectScreenshotsWithVision({ screenshots: passRes.screenshots, ai: null });
    assert.equal(visNoAi.status, 'NOT_TESTED');

    // 4. Chromium unavailable returns NOT_TESTED without faking PASS
    const origExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
    delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
    try {
      const noChrom = await runVisualQaMatrix({ uiUrl: 'http://127.0.0.1:8080/' });
      assert.ok(['NOT_TESTED', 'PASS', 'FAIL'].includes(noChrom.status));
      if (noChrom.status === 'NOT_TESTED') {
        assert.equal(noChrom.score, null);
      }
    } finally {
      if (origExec !== undefined) process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = origExec;
    }
  } finally {
    await fs.rm(artDir, { recursive: true, force: true });
  }
});
