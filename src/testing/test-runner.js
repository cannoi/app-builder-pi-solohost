import fs from 'node:fs/promises';
import path from 'node:path';
import { STATUS } from '../engineering/validation/status.js';
import { isPlaceholderTestScript } from '../engineering/executor/policy.js';
import { redactText } from '../engineering/redact.js';
import { listFiles } from '../utils/fsx.js';

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/.*\.(?:js|mjs|cjs|ts|tsx|jsx)$|\.(?:test|spec)\.(?:js|mjs|cjs|ts|tsx|jsx)$/i;
const ANSI_RE = /\u001b\[[0-9;]*m/g;

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '');
}

async function readPkg(sourceDir) {
  try {
    return JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

export async function findTestFiles(sourceDir) {
  if (!sourceDir) return [];
  try {
    const files = await listFiles(sourceDir);
    return files
      .filter((rel) => TEST_FILE_RE.test(rel) && !/(?:^|\/)(?:node_modules|\.git|dist|build|\.builder)\//i.test(rel))
      .slice(0, 80);
  } catch {
    return [];
  }
}

export async function detectTestRunner(sourceDir, pkgInput = null) {
  const pkg = pkgInput || (await readPkg(sourceDir));
  const scriptBody = String(pkg?.scripts?.test || '').trim();
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const testFiles = await findTestFiles(sourceDir);
  const hasTestFiles = testFiles.length > 0;
  const rootFiles = await fs.readdir(sourceDir).catch(() => []);
  const hasJestConfig = rootFiles.some((name) => /^jest\.config\.(?:[cm]?js|json|ts)$/i.test(name));
  const hasVitestConfig = rootFiles.some((name) => /^vitest\.config\.(?:[cm]?js|ts)$/i.test(name));
  const hasMochaConfig = rootFiles.some((name) => /^(?:\.mocharc\.(?:json|ya?ml|js|cjs)|mocha\.config\.(?:[cm]?js))$/i.test(name));
  const placeholder = isPlaceholderTestScript(scriptBody);

  let runner = 'none';
  let usesNodeTest = false;

  if (!scriptBody) {
    runner = hasVitestConfig ? 'vitest' : hasJestConfig ? 'jest' : hasMochaConfig ? 'mocha' : 'none';
  } else if (placeholder) {
    runner = 'placeholder';
  } else if (/\bvitest\b/i.test(scriptBody) || (deps.vitest && /vitest/i.test(scriptBody))) {
    runner = 'vitest';
  } else if (/\bjest\b/i.test(scriptBody) || (deps.jest && /jest/i.test(scriptBody))) {
    runner = 'jest';
  } else if (/\bmocha\b/i.test(scriptBody) || (deps.mocha && /mocha/i.test(scriptBody))) {
    runner = 'mocha';
  } else if (/\bnode\b[^|;&\n]*--test\b|node:test/i.test(scriptBody)) {
    runner = 'node:test';
    usesNodeTest = true;
  } else {
    runner = 'script';
  }

  return {
    runner,
    scriptBody,
    isPlaceholder: !scriptBody || placeholder,
    usesNodeTest,
    hasTestFiles,
    testFiles,
    hasVitestDep: Boolean(deps.vitest),
    hasJestDep: Boolean(deps.jest),
    hasMochaDep: Boolean(deps.mocha),
    hasJestConfig,
    hasVitestConfig,
    hasMochaConfig,
  };
}

export function testRunnerGlobals(runnerInfo = {}) {
  const runner = runnerInfo.runner || '';
  if (runner === 'jest' || runner === 'vitest' || runner === 'mocha' || runnerInfo.hasJestConfig || runnerInfo.hasVitestConfig || runnerInfo.hasMochaConfig || runnerInfo.hasJestDep || runnerInfo.hasVitestDep || runnerInfo.hasMochaDep) {
    return ['describe', 'xdescribe', 'fdescribe', 'suite', 'test', 'it', 'xtest', 'xit', 'fit', 'expect', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach', 'setup', 'teardown', 'jest', 'vi', 'sinon'];
  }
  return [];
}

/**
 * Only attach `--test-reporter=spec` when package.json's `scripts.test` actually invokes `node --test`
 * (and doesn't already specify a reporter). Passing `--test-reporter=spec` unconditionally breaks Vitest/Jest/custom runners.
 */
export function testExecArgs(runnerInfo) {
  if (!runnerInfo?.usesNodeTest) return [];
  if (/--test-reporter\b/i.test(String(runnerInfo.scriptBody || ''))) return [];
  return ['--test-reporter=spec'];
}

export function parseTestOutput(raw, runner = 'node:test') {
  const clean = stripAnsi(redactText(String(raw || '')));
  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let parsedSummary = false;

  // Node test runner summary (`ℹ tests 4` in spec or `# tests 4` in TAP)
  const nTests = [...clean.matchAll(/^(?:\s*[ℹ#]\s*)tests\s+(\d+)\b/gm)].at(-1);
  const nPass = [...clean.matchAll(/^(?:\s*[ℹ#]\s*)pass\s+(\d+)\b/gm)].at(-1);
  const nFail = [...clean.matchAll(/^(?:\s*[ℹ#]\s*)fail\s+(\d+)\b/gm)].at(-1);
  const nSkip = [...clean.matchAll(/^(?:\s*[ℹ#]\s*)skipped\s+(\d+)\b/gm)].at(-1);

  if (nTests || nPass || nFail) {
    total = Number(nTests?.[1] || 0);
    passed = Number(nPass?.[1] || 0);
    failed = Number(nFail?.[1] || 0);
    skipped = Number(nSkip?.[1] || 0);
    if (total === 0 && (passed || failed || skipped)) total = passed + failed + skipped;
    parsedSummary = true;
  }

  // Vitest / Jest summary (`Tests: 1 failed, 3 passed, 4 total` or `Tests  2 passed (2)`)
  if (!parsedSummary && (runner === 'vitest' || runner === 'jest' || /\bTests?\s*[: ]+\d+/i.test(clean))) {
    const vitestMatch = clean.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(?:(\d+)\s+skipped\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/i);
    if (vitestMatch) {
      failed = Number(vitestMatch[1] || 0);
      skipped = Number(vitestMatch[2] || 0);
      passed = Number(vitestMatch[3] || 0);
      total = Number(vitestMatch[4] || passed + failed + skipped);
      parsedSummary = true;
    } else {
      const jestLine = clean.match(/Tests:\s+([^\n]+)/i)?.[1] || '';
      if (jestLine) {
        const jmFail = jestLine.match(/(\d+)\s+failed/i);
        const jmPass = jestLine.match(/(\d+)\s+passed/i);
        const jmSkip = jestLine.match(/(\d+)\s+(?:skipped|todo)/i);
        const jmTot = jestLine.match(/(\d+)\s+total/i);
        if (jmFail || jmPass || jmTot) {
          failed = Number(jmFail?.[1] || 0);
          passed = Number(jmPass?.[1] || 0);
          skipped = Number(jmSkip?.[1] || 0);
          total = Number(jmTot?.[1] || passed + failed + skipped);
          parsedSummary = true;
        }
      }
    }
  }

  // Mocha summary (`4 passing`, `1 failing`, `1 pending`)
  if (!parsedSummary && (runner === 'mocha' || /\d+\s+passing/i.test(clean))) {
    const mPass = clean.match(/\b(\d+)\s+passing\b/i);
    const mFail = clean.match(/\b(\d+)\s+failing\b/i);
    const mSkip = clean.match(/\b(\d+)\s+(?:pending|skipped)\b/i);
    if (mPass || mFail) {
      passed = Number(mPass?.[1] || 0);
      failed = Number(mFail?.[1] || 0);
      skipped = Number(mSkip?.[1] || 0);
      total = passed + failed + skipped;
      parsedSummary = true;
    }
  }

  // TAP fallback lines (`ok 1 - ...`, `not ok 1 - ...`) or spec lines (`✔ name`, `✖ name`)
  if (!parsedSummary) {
    const tapPass = (clean.match(/^ok\s+\d+\b/gm) || []).length;
    const tapFail = (clean.match(/^not ok\s+\d+\b/gm) || []).length;
    const specPass = (clean.match(/^\s*[✔✓]\s+/gm) || []).length;
    const specFail = (clean.match(/^\s*[✖✗]\s+/gm) || []).length;
    if (tapPass + tapFail > 0) {
      passed = tapPass;
      failed = tapFail;
      total = passed + failed;
    } else if (specPass + specFail > 0) {
      passed = specPass;
      failed = specFail;
      total = passed + failed;
    }
  }

  // Extract failed file:line & failure titles
  const failedLocations = [];
  const seenLoc = new Set();
  const lines = clean.split(/\r?\n/);
  let currentTitle = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const failHead = line.match(/^\s*(?:not ok\s+\d+\s*-|[✖✗]|FAIL)\s+(.+)$/);
    if (failHead) {
      currentTitle = failHead[1].trim().slice(0, 140);
    }
    const locMatch = line.match(/(?:at\s+(?:[^\s()]+\s+\()?|location:\s*['"]?|^\s*)(?:file:\/\/)?([A-Za-z0-9_./\\-]+\.(?:m?js|cjs|ts|tsx|jsx)):(\d+)(?::(\d+))?['")]?/);
    if (locMatch) {
      let file = locMatch[1].replace(/\\/g, '/');
      if (/node:internal|node_modules\//.test(file)) continue;
      // Keep relative path if full path was logged
      const idx = file.search(/(?:^|\/)(?:src|tests?|public|lib|app)\//);
      if (path.isAbsolute(file) && idx >= 0) file = file.slice(idx).replace(/^\/+/, '');
      const lineNo = Number(locMatch[2]);
      const key = `${file}:${lineNo}`;
      if (!seenLoc.has(key)) {
        seenLoc.add(key);
        failedLocations.push({
          file,
          line: lineNo,
          title: currentTitle || 'test failure',
          message: line.trim().slice(0, 220),
        });
        if (failedLocations.length >= 10) break;
      }
    }
  }

  return {
    total,
    passed,
    failed,
    skipped,
    parsedSummary,
    failedLocations,
    excerpt: clean.trim().slice(-2000),
  };
}

export function classifyTestOutcome({
  exitCode = null,
  timedOut = false,
  cancelled = false,
  stdout = '',
  stderr = '',
  error = null,
  runnerInfo = null,
  classification = null,
} = {}) {
  const runner = runnerInfo?.runner || 'node:test';
  if (runner === 'none' || runnerInfo?.isPlaceholder) {
    const reason = runnerInfo?.scriptBody
      ? `PLACEHOLDER_TEST_SCRIPT: "${String(runnerInfo.scriptBody).slice(0, 80)}" is a placeholder`
      : 'NO_TEST_SCRIPT: no runnable test script in package.json';
    return {
      status: STATUS.NOT_AVAILABLE,
      legacyStatus: 'skipped',
      runner,
      reason,
      counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
      failedLocations: [],
      timeout: false,
      unverified: false,
      excerpt: '',
    };
  }

  if (timedOut || classification?.class === 'ENV_TIMEOUT') {
    const combined = stripAnsi(redactText([stderr, stdout, error].filter(Boolean).join('\n')));
    return {
      status: STATUS.TIMEOUT,
      legacyStatus: 'timeout',
      runner,
      reason: 'ENV_TIMEOUT: test execution exceeded its timeout limit',
      envFailure: 'ENV_TIMEOUT',
      counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
      failedLocations: [],
      timeout: true,
      unverified: true,
      excerpt: combined.slice(-1500),
    };
  }

  if (cancelled || (classification && /^ENV_/.test(classification.class || ''))) {
    const cls = classification?.class || 'ENV_CANCELLED';
    const combined = stripAnsi(redactText([stderr, stdout, error].filter(Boolean).join('\n')));
    return {
      status: STATUS.NOT_TESTED,
      legacyStatus: 'skipped',
      runner,
      reason: `${cls}: test execution could not complete due to environment`,
      envFailure: cls,
      counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
      failedLocations: [],
      timeout: false,
      unverified: true,
      excerpt: combined.slice(-1500),
    };
  }

  const combined = [stdout, stderr, error].filter(Boolean).join('\n');
  const parsed = parseTestOutput(combined, runner);

  // CRITICAL truthfulness guard: executing 0 tests in node:test/vitest/jest/mocha (or reporting 0 total) must NEVER produce PASS
  if (exitCode === 0 && parsed.total === 0) {
    const structuredRunner = runnerInfo?.usesNodeTest || ['node:test', 'vitest', 'jest', 'mocha'].includes(runner);
    if (structuredRunner || parsed.parsedSummary) {
      return {
        status: STATUS.NOT_AVAILABLE,
        legacyStatus: 'skipped',
        runner,
        reason: `NO_TESTS_EXECUTED: ${runner} executed 0 test cases`,
        counts: { total: 0, passed: 0, failed: 0, skipped: 0 },
        failedLocations: [],
        timeout: false,
        unverified: true,
        excerpt: parsed.excerpt,
      };
    }
    // Non-placeholder custom test script (e.g. `node t.js` using node:assert) that exited cleanly with 0
    return {
      status: STATUS.PASS,
      legacyStatus: 'passed',
      runner,
      reason: null,
      counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
      failedLocations: [],
      timeout: false,
      unverified: false,
      excerpt: parsed.excerpt,
    };
  }

  if (exitCode === 0 && parsed.failed === 0) {
    return {
      status: STATUS.PASS,
      legacyStatus: 'passed',
      runner,
      reason: null,
      counts: {
        total: parsed.total,
        passed: parsed.passed,
        failed: parsed.failed,
        skipped: parsed.skipped,
      },
      failedLocations: [],
      timeout: false,
      unverified: false,
      excerpt: parsed.excerpt,
    };
  }

  return {
    status: STATUS.FAIL,
    legacyStatus: 'failed',
    runner,
    reason: parsed.failedLocations[0]
      ? `${parsed.failedLocations[0].file}:${parsed.failedLocations[0].line} — ${parsed.failedLocations[0].title}`
      : 'One or more tests failed',
    counts: {
      total: Math.max(parsed.total, parsed.failed || 1),
      passed: parsed.passed,
      failed: Math.max(parsed.failed, exitCode !== 0 && parsed.failed === 0 ? 1 : 0),
      skipped: parsed.skipped,
    },
    failedLocations: parsed.failedLocations,
    timeout: false,
    unverified: false,
    excerpt: parsed.excerpt,
  };
}
