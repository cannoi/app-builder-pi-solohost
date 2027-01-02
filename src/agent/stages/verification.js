/**
 * Default evidence-backed verification for the Unified Agent Loop.
 * Reuses the existing project-intel preview tools and controlled test runner.
 * Unknown or unavailable checks remain NOT_TESTED; they never become PASS.
 */

const PASS_STATUSES = new Set(['PASS', 'PASSED', 'passed', 'ok']);
const FAIL_STATUSES = new Set(['FAIL', 'FAILED', 'failed', 'timeout']);

function normalizeChecks(checks = [], projectDiscovery = null) {
  const supplied = Array.isArray(checks) ? checks.filter((c) => c && typeof c === 'object') : [];
  const verificationChecks = supplied.filter((c) => String(c.type || '').toLowerCase() !== 'files_changed');
  const routes = Array.isArray(projectDiscovery?.routes) ? projectDiscovery.routes : [];
  const healthExists = routes.some((r) => String(r?.route || '') === '/health');
  const hasSyntax = verificationChecks.some((c) => String(c.type || '').toLowerCase() === 'syntax');
  const hasHttp = verificationChecks.some((c) => ['http', 'preview'].includes(String(c.type || '').toLowerCase()));
  return [
    ...verificationChecks,
    ...(hasSyntax ? [] : [{ id: 'project_syntax', type: 'syntax', tool: 'syntax_check', measurable: true }]),
    ...(hasHttp ? [] : [{ id: 'preview_http', type: 'http', method: 'GET', path: healthExists ? '/health' : '/', expectedStatus: [200, 299], measurable: true }]),
  ];
}

function statusOf(result) {
  const status = String(result?.overallStatus || result?.verdict || result?.status || '').trim();
  if (result?.ok === true || PASS_STATUSES.has(status)) return 'PASS';
  if (result?.ok === false || FAIL_STATUSES.has(status)) return 'FAIL';
  return 'NOT_TESTED';
}

export async function verifyUnifiedProject({
  project = null,
  projects = null,
  checks = [],
  projectDiscovery = null,
  restart = false,
  signal = null,
  runTool = null,
  runTests = null,
} = {}) {
  const sourceDir = String(
    project?.dir
    || (project?.slug && typeof projects?.sourceDir === 'function' ? projects.sourceDir(project.slug) : '')
    || '',
  ).trim();
  if (!sourceDir) {
    return { ok: false, verified: false, verdict: 'NOT_TESTED', overallStatus: 'NOT_TESTED', code: 'VERIFICATION_CONTEXT_UNAVAILABLE', reason: 'Project source or verification tools are unavailable.', checks: [], evidenceIds: [] };
  }

  let toolRunner = runTool;
  if (typeof toolRunner !== 'function') {
    try { ({ runIntelTool: toolRunner } = await import('../tools/project-intel-tools.js')); }
    catch (err) { return { ok: false, verified: false, verdict: 'NOT_TESTED', overallStatus: 'NOT_TESTED', code: 'VERIFICATION_TOOL_UNAVAILABLE', reason: String(err?.message || err).slice(0, 240), checks: [], evidenceIds: [] }; }
  }
  const opts = { sourceDir, project, projects, signal };
  const planChecks = normalizeChecks(checks, projectDiscovery);
  const results = [];
  let previewStarted = false;
  let previewStartResult = null;

  for (const check of planChecks.slice(0, 12)) {
    const type = String(check.type || '').toLowerCase();
    const id = String(check.id || `${type}_${results.length + 1}`).slice(0, 100);
    if (type === 'syntax') {
      const result = await toolRunner({ tool: 'syntax_check' }, opts).catch((err) => ({ ok: false, status: 'NOT_TESTED', error: String(err?.message || err) }));
      const state = statusOf(result);
      results.push({ id, type, pass: state === 'PASS', status: state, summary: result?.error || result?.data?.failed?.[0]?.message || `syntax_check: ${state}`, evidence: result?.data || null });
      if (state === 'FAIL') break;
      continue;
    }

    if (type === 'command') {
      const command = String(check.command || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (!['npm test', 'npm run test'].includes(command)) {
        results.push({ id, type, pass: false, status: 'NOT_TESTED', summary: 'Command is not in the bounded verification allowlist.' });
        continue;
      }
      let testRunner = runTests;
      if (typeof testRunner !== 'function') {
        try { ({ runNodeTests: testRunner } = await import('../../testing/engine.js')); }
        catch (err) { results.push({ id, type, pass: false, status: 'NOT_TESTED', summary: String(err?.message || err).slice(0, 240) }); continue; }
      }
      const result = await testRunner(sourceDir, Math.min(120_000, Math.max(5_000, Number(check.timeoutMs) || 60_000))).catch((err) => ({ status: 'failed', error: String(err?.message || err) }));
      const state = result?.status === 'passed' ? 'PASS' : (result?.status === 'failed' ? 'FAIL' : 'NOT_TESTED');
      results.push({ id, type, pass: state === 'PASS', status: state, summary: result?.reason || result?.error || `npm test: ${state}`, evidence: { runner: result?.runner || null, counts: result?.counts || null, durationMs: result?.durationMs || null } });
      if (state === 'FAIL') break;
      continue;
    }

    if (type === 'http' || type === 'preview') {
      if (!previewStarted) {
        previewStartResult = await toolRunner({ tool: 'start_preview', restart: Boolean(restart) }, opts).catch((err) => ({ ok: false, status: 'NOT_TESTED', error: String(err?.message || err) }));
        previewStarted = true;
      }
      if (previewStartResult?.ok !== true) {
        const unavailable = ['NOT_AVAILABLE', 'NOT_TESTED'].includes(String(previewStartResult?.status || '').toUpperCase())
          || ['PREVIEW_START_UNAVAILABLE', 'NO_PROJECT'].includes(String(previewStartResult?.code || ''));
        results.push({ id, type, pass: false, status: unavailable ? 'NOT_TESTED' : 'FAIL', summary: previewStartResult?.error || previewStartResult?.code || 'Preview could not be started.' });
        continue;
      }
      const method = String(check.method || 'GET').toUpperCase();
      const hasExplicitPostPayload = method === 'POST' && (Boolean(check.multipart) || check.body !== undefined);
      if (!['GET', 'HEAD'].includes(method) && !hasExplicitPostPayload) {
        results.push({ id, type, pass: false, status: 'NOT_TESTED', summary: `Unsafe automatic preview method is not supported: ${method}` });
        continue;
      }
      const reqPayload = {
        tool: 'preview_request',
        method,
        path: String(check.path || '/health'),
        timeoutMs: Number(check.timeoutMs) || 8000,
        ...(check.headers && typeof check.headers === 'object' ? { headers: check.headers } : {}),
        ...(check.cookies && typeof check.cookies === 'object' ? { cookies: check.cookies } : {}),
        ...(check.multipart && typeof check.multipart === 'object' ? { multipart: check.multipart } : {}),
        ...(check.body !== undefined ? { body: check.body } : {}),
      };
      const request = await toolRunner(reqPayload, opts)
        .catch((err) => ({ ok: false, status: 'FAIL', error: String(err?.message || err) }));
      const expected = Array.isArray(check.expectedStatus) && check.expectedStatus.length ? check.expectedStatus : [200, 299];
      const httpStatus = Number(request?.httpStatus || 0);
      const expectedPass = httpStatus >= Number(expected[0] || 200) && httpStatus <= Number(expected[1] || 299);
      const requestStatus = String(request?.status || '').toUpperCase();
      const state = requestStatus === 'NOT_TESTED' || requestStatus === 'NOT_AVAILABLE'
        ? 'NOT_TESTED'
        : (request?.ok === true && expectedPass ? 'PASS' : 'FAIL');
      results.push({ id, type, pass: state === 'PASS', status: state, path: String(check.path || '/health'), httpStatus: httpStatus || null, summary: request?.error || `HTTP ${httpStatus || 'no response'} for ${String(check.path || '/health')}`, evidence: { contentType: request?.contentType || '', bodySnippet: request?.bodySnippet || '' } });
      continue;
    }

    results.push({ id, type, pass: false, status: 'NOT_TESTED', summary: `Unsupported verification check type: ${type || 'unknown'}` });
  }

  const failed = results.some((r) => r.status === 'FAIL');
  const untested = results.some((r) => r.status === 'NOT_TESTED');
  const allPassed = results.length > 0 && results.every((r) => r.status === 'PASS' && r.pass === true);
  const overallStatus = failed ? 'FAIL' : (allPassed ? 'PASS' : 'NOT_TESTED');
  const evidenceIds = results.filter((r) => r.pass).map((r) => `unified:${r.type}:${r.id}:${r.httpStatus || 'ok'}`);
  return {
    ok: overallStatus === 'PASS',
    verified: overallStatus === 'PASS',
    verdict: overallStatus,
    overallStatus,
    code: overallStatus === 'NOT_TESTED' ? 'VERIFICATION_INCOMPLETE' : undefined,
    reason: failed ? 'One or more verification checks failed.' : (untested ? 'One or more verification checks could not be executed.' : undefined),
    summary: `${results.filter((r) => r.pass).length}/${results.length} verification checks passed`,
    checks: results,
    evidenceIds,
    preview: previewStartResult ? { ok: previewStartResult.ok === true, port: previewStartResult.port || null, url: previewStartResult.url || null } : null,
  };
}

export default { verifyUnifiedProject };
