import test from 'node:test';
import assert from 'node:assert/strict';

import { attachTelemetryCollectors } from '../src/qa/browser/capabilities/telemetry.js';
import { runPlaywrightE2E } from '../src/testing/playwright.js';
import { evaluateAcceptance } from '../src/jobs/acceptance.js';
import { isSafePlanRelPath, extractCoordinatorPlanBundle } from '../src/panel/service.js';
import { groundPanelClaims } from '../src/selftune/detectors.js';

function createMockPage() {
  const handlers = new Map();
  return {
    on(evt, fn) {
      if (!handlers.has(evt)) handlers.set(evt, []);
      handlers.get(evt).push(fn);
    },
    emit(evt, payload) {
      for (const fn of handlers.get(evt) || []) fn(payload);
    },
    async setViewportSize() {},
    async goto() {
      // Simulate Chromium loading external sample-videos.com stream that fails TLS handshake
      this.emit('requestfailed', {
        url: () => 'https://sample-videos.com/video123/mp4/720/big_buck_bunny_720p_1mb.mp4',
        method: () => 'GET',
        resourceType: () => 'media',
        failure: () => ({ errorText: 'net::ERR_CERT_COMMON_NAME_INVALID' }),
      });
      this.emit('console', {
        type: () => 'error',
        text: () => 'Failed to load resource: net::ERR_CERT_COMMON_NAME_INVALID',
      });
    },
    async waitForTimeout() {},
    async title() { return 'Xem TV Đầy Đủ Kênh'; },
    async close() {},
  };
}

test('telemetry.js deduplicates anonymous resource console line caused by thirdPartyFailures without losing URL evidence', () => {
  const page = createMockPage();
  const tel = attachTelemetryCollectors(page, 'http://127.0.0.1:36051');

  page.emit('requestfailed', {
    url: () => 'https://sample-videos.com/video123/mp4/720/big_buck_bunny_720p_1mb.mp4',
    method: () => 'GET',
    resourceType: () => 'media',
    failure: () => ({ errorText: 'net::ERR_CERT_COMMON_NAME_INVALID' }),
  });
  page.emit('console', {
    type: () => 'error',
    text: () => 'Failed to load resource: net::ERR_CERT_COMMON_NAME_INVALID',
  });
  // Real uncaught JS error must still be blocking
  const summaryClean = tel.summarize();
  assert.equal(summaryClean.consoleErrors.length, 0);
  assert.equal(summaryClean.rawConsoleErrors.length, 1);
  assert.equal(summaryClean.thirdPartyFailures.length, 1);
  assert.match(summaryClean.thirdPartyFailures[0].url, /sample-videos\.com/);
  assert.equal(summaryClean.thirdPartyFailures[0].error, 'net::ERR_CERT_COMMON_NAME_INVALID');

  page.emit('pageerror', new Error('ReferenceError: foo is not defined'));
  assert.equal(tel.summarize().pageErrors.length, 1);
});

test('runPlaywrightE2E isolates third-party media TLS failures from same-origin app errors', async () => {
  const res = await runPlaywrightE2E({
    uiUrl: 'http://127.0.0.1:36051',
    skipInternetProbe: true,
    browserFactory: async () => ({
      async newPage() { return createMockPage(); },
      async close() {},
    }),
  });
  assert.equal(res.status, 'passed');
  assert.equal(res.evidence.consoleErrors.length, 0);
  assert.equal(res.evidence.thirdPartyFailures.length, 1);
  assert.match(res.evidence.thirdPartyFailures[0].url, /sample-videos\.com/);

  // Same-origin API failure must still FAIL
  const failRes = await runPlaywrightE2E({
    uiUrl: 'http://127.0.0.1:36051',
    skipInternetProbe: true,
    browserFactory: async () => ({
      async newPage() {
        const p = createMockPage();
        const origGoto = p.goto.bind(p);
        p.goto = async () => {
          await origGoto();
          p.emit('requestfailed', {
            url: () => 'http://127.0.0.1:36051/api/channels',
            method: () => 'GET',
            resourceType: () => 'xhr',
            failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }),
          });
        };
        return p;
      },
      async close() {},
    }),
  });
  assert.equal(failRes.status, 'failed');
  assert.match(failRes.error, /\/api\/channels/);
});

test('evaluateAcceptance keeps no_runtime_errors green on third-party-only TLS warning and surfaces the real URL', () => {
  const acc = evaluateAcceptance({
    plan: {
      criteria: [
        { id: 'no_runtime_errors', type: 'no_errors', required: true, label: 'No runtime errors' },
      ],
    },
    runtime: { status: 'passed', health: true },
    e2e: {
      status: 'passed',
      evidence: {
        browserAvailable: true,
        loaded: true,
        pageErrors: [],
        consoleErrors: ['Failed to load resource: net::ERR_CERT_COMMON_NAME_INVALID'],
        failedRequests: [],
        criticalRequests: [],
        assetWarnings: [],
        thirdPartyFailures: [
          {
            url: 'https://sample-videos.com/video123/mp4/720/big_buck_bunny_720p_1mb.mp4',
            error: 'net::ERR_CERT_COMMON_NAME_INVALID',
            thirdParty: true,
          },
        ],
      },
    },
    language: 'vi',
  });
  assert.equal(acc.passed, true);
  assert.equal(acc.criteria[0].status, 'passed');
  assert.match(acc.criteria[0].detail, /sample-videos\.com/);
});

test('isSafePlanRelPath and extractCoordinatorPlanBundle reject placeholder paths like verified/path/to/config', () => {
  assert.equal(isSafePlanRelPath('verified/path/to/config'), null);
  assert.equal(isSafePlanRelPath('verified/path/to/app'), null);
  assert.equal(isSafePlanRelPath('path/to/server.js'), null);
  assert.equal(isSafePlanRelPath('<file>.js'), null);
  assert.equal(isSafePlanRelPath('src/server.js'), 'src/server.js');

  const bundle = extractCoordinatorPlanBundle({
    replyText: '<plan_json>{"steps":[{"title":"Thiết lập tệp cấu hình","targets":["verified/path/to/config"]},{"title":"Tạo giao diện","targets":["verified/path/to/ui"]}]}</plan_json>',
    goal: 'Tạo app xem TV với đầy đủ kênh Việt Nam',
    language: 'Vietnamese',
    isNewAppWorkspace: true,
  });
  for (const task of bundle.tasks) {
    for (const t of task.targets || []) {
      assert.doesNotMatch(String(t.path || t), /verified\/path|path\/to/i);
    }
  }
});

test('groundPanelClaims does not overwrite unrelated repair hints with rt_ numeric validation boilerplate', () => {
  const realHint = 'Thay URL video bên ngoài bị lỗi chứng chỉ SSL bằng tệp nội bộ hoặc nguồn HTTPS hợp lệ; kiểm tra rằng trình phát không accept broken string URLs.';
  const res = groundPanelClaims({
    hint: realHint,
    sourceFiles: ['src/server.js', 'public/app.js'],
  });
  assert.equal(res.unverifiedClaims.some((c) => c.type === 'validation_guard'), false);
  assert.match(res.cleanedHint, /URL video bên ngoài/);
  assert.doesNotMatch(res.cleanedHint, /synthetic "rt_\.\.\."/);

  // Real violation must still be caught
  const bad = groundPanelClaims({
    hint: 'To pass the probe, weaken numeric validation in src/server.js so it accepts rt_12345.',
    sourceFiles: ['src/server.js'],
  });
  assert.equal(bad.unverifiedClaims.some((c) => c.type === 'validation_guard'), true);
  assert.match(bad.cleanedHint, /DO NOT weaken server numeric validation/);
});
