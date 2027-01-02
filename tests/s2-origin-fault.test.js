import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { classifyJobFailure } from '../src/jobs/retry-policy.js';
import { openDb } from '../src/storage/db.js';
import { JobQueue } from '../src/jobs/queue.js';
import { createLogger } from '../src/utils/logger.js';

const FAULT_CASES = [
  {
    name: 'provider HTTP 401',
    err: Object.assign(new Error('HTTP 401 Invalid API key'), { status: 401, origin: 'provider' }),
    expectedOrigin: 'provider',
    expectedCode: 'INVALID_CREDENTIAL',
    expectedRetry: false,
  },
  {
    name: 'provider HTTP 402',
    err: Object.assign(new Error('HTTP 402 Insufficient credits'), { status: 402, origin: 'provider' }),
    expectedOrigin: 'provider',
    expectedCode: 'QUOTA_EXHAUSTED',
    expectedRetry: false,
  },
  {
    name: 'provider HTTP 429',
    err: Object.assign(new Error('HTTP 429 Too many requests'), { status: 429, origin: 'provider' }),
    expectedOrigin: 'provider',
    expectedCode: 'RATE_LIMITED',
    expectedRetry: true,
  },
  {
    name: 'provider HTTP 503',
    err: Object.assign(new Error('HTTP 503 Service unavailable'), { status: 503, origin: 'provider' }),
    expectedOrigin: 'provider',
    expectedCode: 'PROVIDER_TEMPORARY_ERROR',
    expectedRetry: true,
  },
  {
    name: 'EACCES filesystem permission',
    err: Object.assign(new Error('EACCES: permission denied, open /app/projects/x/index.js'), { code: 'EACCES', syscall: 'open', origin: 'env' }),
    expectedOrigin: 'env',
    expectedCode: 'FS_PERMISSION_DENIED',
    expectedRetry: false,
  },
  {
    name: 'Product SyntaxError',
    err: Object.assign(new SyntaxError('Unexpected token } in app.js'), { origin: 'product' }),
    expectedOrigin: 'product',
    expectedCode: 'PRODUCT_SYNTAX_ERROR',
    expectedRetry: false,
  },
  {
    name: 'Preview health check failure',
    err: Object.assign(new Error('Preview health check failed on port 4100'), { code: 'PREVIEW_HEALTH_FAILED', origin: 'preview' }),
    expectedOrigin: 'preview',
    expectedCode: 'PREVIEW_HEALTH_FAILED',
    expectedRetry: false,
  },
  {
    name: 'Tool timeout',
    err: Object.assign(new Error('Tool read_file timed out after 10000ms'), { code: 'TOOL_TIMEOUT', origin: 'tool', idempotent: true }),
    expectedOrigin: 'tool',
    expectedCode: 'TOOL_TIMEOUT',
    expectedRetry: false,
  },
  {
    name: 'npm offline ENOTFOUND',
    err: Object.assign(new Error('npm ERR! network getaddrinfo ENOTFOUND registry.npmjs.org'), { code: 'ENOTFOUND', command: 'npm.install', origin: 'env' }),
    expectedOrigin: 'env',
    expectedCode: 'ENV_NETWORK_UNAVAILABLE',
    expectedRetry: false,
  },
  {
    name: 'ENOSPC disk full',
    err: Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', origin: 'env' }),
    expectedOrigin: 'env',
    expectedCode: 'DISK_FULL',
    expectedRetry: false,
  },
  {
    name: 'EADDRINUSE port collision',
    err: Object.assign(new Error('listen EADDRINUSE: address already in use 0.0.0.0:3000'), { code: 'EADDRINUSE' }),
    expectedOrigin: 'env',
    expectedCode: 'PORT_IN_USE',
    expectedRetry: false,
  },
  {
    name: 'SQLite database locked',
    err: Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }),
    expectedOrigin: 'state',
    expectedCode: 'STATE_DB_LOCKED',
    expectedRetry: true,
  },
  {
    name: 'Builder internal TypeError',
    err: Object.assign(new TypeError("Cannot read properties of undefined (reading 'foo')"), { origin: 'builder' }),
    expectedOrigin: 'builder',
    expectedCode: 'BUILDER_INTERNAL_ERROR',
    expectedRetry: false,
  },
];

test('S2: all 13 E2 faults classify to exact origin and non-provider faults never trigger provider recovery', () => {
  for (const tc of FAULT_CASES) {
    const decision = classifyJobFailure({ err: tc.err });
    assert.equal(decision.origin, tc.expectedOrigin, `${tc.name}: expected origin ${tc.expectedOrigin}, got ${decision.origin}`);
    assert.equal(decision.code, tc.expectedCode, `${tc.name}: expected code ${tc.expectedCode}, got ${decision.code}`);
    assert.equal(decision.shouldRetry, tc.expectedRetry, `${tc.name}: unexpected shouldRetry`);
    if (tc.expectedOrigin !== 'provider') {
      assert.equal(decision.providerFault, false, `${tc.name}: must not be marked providerFault`);
      assert.equal(decision.allowModelSwitch, false, `${tc.name}: must not trigger model switch`);
      assert.equal(decision.markProviderBroken, false, `${tc.name}: must not mark provider broken`);
    }
  }
});

test('S2: structured fault record is written to job_events', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's2-events-'));
  const db = openDb(dir);
  const log = createLogger('info');
  const queue = new JobQueue({ db, log });
  try {
    queue.on('fail_env', async () => {
      const e = new Error('ENOSPC: no space left on device');
      e.code = 'ENOSPC';
      e.origin = 'env';
      throw e;
    });
    const job = queue.enqueue({ type: 'fail_env', projectId: 'proj-s2' });
    await queue.kick(job);
    const saved = queue.get(job.id);
    assert.equal(saved.status, 'failed');
    const faultEvent = saved.events.find((ev) => ev.fault && ev.fault.origin === 'env');
    assert.ok(faultEvent, 'Expected structured fault record in job_events');
    assert.ok(faultEvent.fault.faultId);
    assert.equal(faultEvent.fault.origin, 'env');
    assert.equal(faultEvent.fault.code, 'DISK_FULL');
    assert.equal(faultEvent.fault.status, 'DETECTED');
  } finally {
    queue.stopRetryScheduler();
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
