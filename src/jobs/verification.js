const PLACEHOLDER_OR_EMPTY_RE = /^(?:NO_TEST_SCRIPT|PLACEHOLDER_TEST_SCRIPT|NO_TESTS_EXECUTED)\b/;

export function acceptanceCriteriaSatisfied(acceptance) {
  if (!acceptance || typeof acceptance !== 'object') return true;
  if (acceptance.unverified === true) return false;
  const count = Number(acceptance.totalCount ?? acceptance.criteria?.length ?? 0);
  if (count <= 0) return acceptance.passed !== false;
  return acceptance.passed === true;
}

export function normalizeVerificationStatus(raw, extra = {}) {
  const reason = String(extra.reason || '');
  if (extra.timeout === true || raw === 'timeout' || raw === 'TIMEOUT') return 'TIMEOUT';
  if (PLACEHOLDER_OR_EMPTY_RE.test(reason)) return 'NOT_AVAILABLE';
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'passed' || s === 'pass') return 'PASS';
  if (s === 'failed' || s === 'fail' || s === 'error') return 'FAIL';
  if (s === 'warning' || s === 'warn') return 'WARNING';
  if (s === 'not_available' || s === 'unavailable' || s === 'preview_limited') return 'NOT_AVAILABLE';
  if (s === 'skipped' || s === 'not_tested' || s === 'pending' || !s) return 'NOT_TESTED';
  return 'NOT_TESTED';
}

export function mergeVerificationState(previous = {}, verified = {}) {
  return {
    ...previous,
    staticResult: verified.staticResult || previous.staticResult || null,
    unitTestResult: verified.unitTestResult || verified.nodeResult || previous.unitTestResult || previous.nodeResult || null,
    nodeResult: verified.nodeResult || previous.nodeResult || null,
    buildResult: verified.buildResult || previous.buildResult || null,
    runtimeResult: verified.runtimeResult || previous.runtimeResult || null,
    httpResult: verified.httpResult || previous.httpResult || null,
    browserResult: verified.browserResult || verified.e2e || previous.browserResult || null,
    scan: verified.scan || previous.scan || null,
    preview: verified.dockerBuild || verified.preview || previous.preview || null,
    dockerBuild: verified.dockerBuild || previous.dockerBuild || null,
    e2e: verified.e2e || previous.e2e || null,
    testPlan: verified.testPlan || previous.testPlan || null,
    acceptanceResult: verified.acceptanceResult || previous.acceptanceResult || null,
    imageFile: verified.imageFile || previous.imageFile || null,
    securityRepair: verified.securityRepair || previous.securityRepair || null,
    verifiedAt: new Date().toISOString(),
  };
}

export function buildVerificationSummary(state = {}) {
  const staticSrc = state.staticResult || null;
  const staticStatus = staticSrc ? normalizeVerificationStatus(staticSrc.status) : 'NOT_TESTED';

  const testSrc = state.unitTestResult || state.nodeResult || null;
  const testStatus = testSrc
    ? normalizeVerificationStatus(testSrc.status, { reason: testSrc.reason, timeout: testSrc.timeout })
    : 'NOT_TESTED';

  const buildSrc = state.buildResult || null;
  let buildStatus = 'NOT_TESTED';
  if (buildSrc) {
    buildStatus = normalizeVerificationStatus(buildSrc.status, { reason: buildSrc.reason, timeout: buildSrc.timeout });
  } else if (testSrc?.stage === 'build') {
    buildStatus = normalizeVerificationStatus(testSrc.status, { timeout: testSrc.timeout });
  } else if (testSrc?.build === 'passed') {
    buildStatus = 'PASS';
  }

  const runtimeSrc = state.runtimeResult || state.runtime || state.preview || state.dockerBuild || null;
  let runtimeStatus = 'NOT_TESTED';
  if (runtimeSrc) {
    if (runtimeSrc.status === 'preview_limited') runtimeStatus = 'NOT_AVAILABLE';
    else runtimeStatus = normalizeVerificationStatus(runtimeSrc.status, { timeout: runtimeSrc.timeout });
  }

  const browserSrc = state.e2e || state.browserResult || state.runtime?.e2e || state.preview?.e2e || null;
  let browserStatus = 'NOT_TESTED';
  if (browserSrc) {
    const unavailable = browserSrc.status === 'not_available'
      || /chromium|playwright.*not available|browser.*unavailable|CHROMIUM_NOT_INSTALLED|Browser QA skipped|Executable doesn't exist/i.test(String(browserSrc.reason || browserSrc.error || ''));
    browserStatus = unavailable
      ? 'NOT_AVAILABLE'
      : normalizeVerificationStatus(browserSrc.status, { timeout: browserSrc.timeout });
  }

  const accSrc = state.acceptanceResult || state.acceptance?.evaluation || state.acceptance || null;
  let acceptanceStatus = 'NOT_TESTED';
  if (accSrc) {
    if (accSrc.unverified) acceptanceStatus = 'NOT_TESTED';
    else if (typeof accSrc.passed === 'boolean') acceptanceStatus = accSrc.passed ? 'PASS' : 'FAIL';
    else if (accSrc.status) acceptanceStatus = normalizeVerificationStatus(accSrc.status);
  }

  const counts = testSrc?.counts || { total: 0, passed: 0, failed: 0, skipped: 0 };
  const failedLocations = Array.isArray(testSrc?.failedLocations) ? testSrc.failedLocations.slice(0, 6) : [];
  const testDetail = (() => {
    if (testStatus === 'PASS' && counts.total > 0) return `${counts.passed}/${counts.total} passed (${testSrc?.runner || 'node:test'})`;
    if (testStatus === 'FAIL') {
      const loc = failedLocations[0] ? ` @ ${failedLocations[0].file}:${failedLocations[0].line}` : '';
      return `${counts.failed || 1} failed${loc}`;
    }
    if (testStatus === 'TIMEOUT') return testSrc?.reason || 'Test execution timed out';
    if (testStatus === 'NOT_AVAILABLE') return testSrc?.reason || 'No executable test suite';
    if (testStatus === 'NOT_TESTED') return testSrc?.reason || 'Not executed yet';
    return '';
  })();

  const channels = {
    static: {
      status: staticStatus,
      passed: Number(staticSrc?.passed || 0),
      failed: Number(staticSrc?.failed || 0),
      detail: staticSrc ? `${staticSrc.passed || 0} passed, ${staticSrc.failed || 0} failed` : 'Not checked yet',
    },
    tests: {
      status: testStatus,
      runner: testSrc?.runner || null,
      counts,
      failedLocations,
      reason: testSrc?.reason || null,
      timeout: Boolean(testSrc?.timeout),
      detail: testDetail,
    },
    build: {
      status: buildStatus,
      detail: buildStatus === 'PASS' ? 'Build passed' : buildStatus === 'FAIL' ? (buildSrc?.error || testSrc?.error || 'Build failed') : 'Not required / not run',
    },
    runtime: {
      status: runtimeStatus,
      health: Boolean(runtimeSrc?.health),
      previewPath: runtimeSrc?.publicUiUrl || runtimeSrc?.previewPath || null,
      detail: runtimeStatus === 'PASS'
        ? (runtimeSrc?.health ? 'Healthy preview running' : 'Preview started')
        : (runtimeSrc?.error || (runtimeStatus === 'NOT_AVAILABLE' ? 'Preview limited for framework' : 'Not started yet')),
    },
    browser: {
      status: browserStatus,
      detail: browserStatus === 'PASS'
        ? (browserSrc?.interactions?.canvasGame?.changed ? 'DOM & canvas controls verified' : 'Browser checks passed')
        : (browserSrc?.error || browserSrc?.reason || (browserStatus === 'NOT_AVAILABLE' ? 'Chromium unavailable' : 'Not run yet')),
    },
    acceptance: {
      status: acceptanceStatus,
      passedCount: Number(accSrc?.passedCount || 0),
      totalCount: Number(accSrc?.totalCount || accSrc?.criteria?.length || 0),
      detail: accSrc?.summaryText
        || (acceptanceStatus === 'NOT_TESTED' ? 'Not evaluated yet' : `${accSrc?.passedCount || 0}/${accSrc?.totalCount || 0} criteria`),
    },
  };

  const allStatuses = Object.values(channels).map((c) => c.status);
  const requiredStatuses = [staticStatus, testStatus, runtimeStatus, browserStatus, acceptanceStatus];
  let overallStatus = 'NOT_TESTED';
  if (allStatuses.includes('FAIL')) {
    overallStatus = 'FAIL';
  } else if (allStatuses.includes('TIMEOUT')) {
    overallStatus = 'TIMEOUT';
  } else if (allStatuses.some((s) => s === 'PASS' || s === 'WARNING')) {
    const anyIncomplete = requiredStatuses.some((s) => s !== 'PASS') || buildStatus === 'WARNING';
    overallStatus = anyIncomplete ? 'PARTIAL' : 'PASS';
  }

  return {
    overallStatus,
    verifiedAt: state.verifiedAt || new Date().toISOString(),
    channels,
  };
}

