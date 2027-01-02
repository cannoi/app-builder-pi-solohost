import fs from 'node:fs/promises';
import path from 'node:path';
import { listFiles } from '../utils/fsx.js';
import { looksLikeSecret, maskSecrets } from '../utils/mask.js';
import { classifyCredentialSnippet, isBlockingSecurityFinding } from './classify.js';
import { pyScanSecurity } from '../engineering/python-engine.js';

const SKIP = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2']);

export async function scanProject(sourceDir) {
  const findings = [];
  const files = await listFiles(sourceDir);
  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    if (SKIP.has(ext)) continue;
    const full = path.join(sourceDir, rel);
    const text = await fs.readFile(full, 'utf8').catch(() => '');
    scanFile(rel, text, findings);
  }

  // B6: Merge complementary Python static security analysis (non-bypassable; JS rules remain active on fallback)
  let pythonEngineUsed = false;
  let pythonEvidenceLevel = null;
  try {
    const pySec = await pyScanSecurity(sourceDir, { timeoutMs: 6_000 });
    if (pySec?.ok && pySec.data?.findings) {
      pythonEngineUsed = true;
      pythonEvidenceLevel = pySec.evidenceLevel || 'VERIFIED';
      const seenIds = new Set(findings.map((f) => `${f.check}:${f.file}:${f.class || ''}`));
      for (const pf of pySec.data.findings) {
        const key = `${pf.check}:${pf.file}:${pf.class || ''}`;
        if (seenIds.has(key)) continue;
        // Never allow Python to escalate test/example/public config files already marked non-blocking
        if (pf.class === 'REAL_SECRET' && findings.some((f) => f.file === pf.file && f.operationImpact === 'CONTINUE' && f.check === 'SECRET_SCAN')) {
          continue;
        }
        seenIds.add(key);
        push(findings, pf);
      }
    }
  } catch { /* JS security gate remains active */ }

  const blocking = findings.filter((f) => isBlockingSecurityFinding(f));
  const critical = blocking.length;
  const warning = findings.filter((f) => f.severity === 'warning' && !isBlockingSecurityFinding(f)).length;
  const notices = findings.filter((f) => f.severity === 'notice').length;

  const fixes = findings.map((f) => ({
    id: f.id,
    severity: f.severity,
    class: f.class || null,
    operationImpact: f.operationImpact || null,
    title: f.title,
    file: f.file,
    line: f.line || null,
    rootCause: f.rootCause,
    fix: f.fix,
    autoFix: Boolean(f.autoFix),
  }));

  // status BLOCK only when high-impact findings must stop public release
  const status = critical ? 'BLOCK' : warning ? 'WARNING' : notices ? 'NOTICE' : 'PASS';

  const copyForAi = buildSecurityReport({ critical, warning, notices, findings });
  return {
    status,
    critical,
    warning,
    notices,
    findings,
    fixes,
    summary: critical
      ? `${critical} high-impact security issue(s) must be fixed before public release.`
      : warning
        ? `${warning} security warning(s) — operation can continue; review recommended.`
        : notices
          ? `${notices} configuration notice(s) — user-defined values preserved.`
          : 'No blocking security issues detected.',
    copy_for_ai: copyForAi,
    // Explicit contract: notices/warnings do not fail the operation
    operationImpact: critical ? 'BLOCK_PUBLIC_RELEASE' : 'CONTINUE',
    engine: pythonEngineUsed ? 'hybrid-node-python' : 'node-fallback',
    ...(pythonEvidenceLevel ? { pythonEvidenceLevel } : {}),
  };
}

function push(findings, item) {
  findings.push({
    id: item.id,
    severity: item.severity,
    class: item.class || null,
    operationImpact: item.operationImpact || null,
    check: item.check,
    file: item.file,
    line: item.line || null,
    title: item.title,
    detail: item.detail,
    rootCause: item.rootCause,
    fix: item.fix,
    autoFix: Boolean(item.autoFix),
  });
}

function scanFile(rel, text, findings) {
  if (rel === '.env' || rel.endsWith('/.env')) {
    push(findings, {
      id: 'secret-env-file',
      severity: 'critical',
      class: 'REAL_SECRET',
      operationImpact: 'BLOCK_PUBLIC_RELEASE',
      check: 'SECRET_SCAN',
      file: rel,
      title: 'Environment secret file is included in the app source.',
      detail: '.env files can contain API keys, passwords, tokens, or private configuration and must not be published.',
      rootCause: 'A runtime secret file is inside the project source tree.',
      fix: 'Remove the .env file from the project source, keep secrets in SoloHost configuration, and add .env to .gitignore.',
      autoFix: true,
    });
  }

  if (looksLikeSecret(text) || /\b(token|secret|password|api[_-]?key|HUB_ID|INGEST_TOKEN|PUBLIC_BASE_URL)\b/i.test(text)) {
    const classified = classifyCredentialSnippet({ text, file: rel });
    // Do not escalate USER_DEFINED / EXAMPLE / TEST to critical
    const severity = classified.severity === 'critical' && classified.operationImpact === 'BLOCK_PUBLIC_RELEASE'
      ? 'critical'
      : classified.severity;
    push(findings, {
      id: `secret-source:${rel}:${classified.class}`,
      severity,
      class: classified.class,
      operationImpact: classified.operationImpact,
      check: 'SECRET_SCAN',
      file: rel,
      title: classified.title,
      detail: maskSecrets(String(text).slice(0, 240)),
      rootCause: `Classified as ${classified.class} (confidence ${classified.confidence}).`,
      fix: classified.operationImpact === 'CONTINUE' || classified.operationImpact === 'CONTINUE_WITH_WARNING'
        ? 'No change required for this configuration value. Optionally move secrets to SoloHost config later.'
        : 'Move the credential to SoloHost configuration, remove the literal from source, and rotate if it was real.',
      autoFix: false,
    });
  }

  if (hasOperationalDockerSocket(rel, text)) {
    push(findings, {
      id: `docker-socket:${rel}`,
      severity: 'critical',
      class: 'DOCKER_SOCKET',
      operationImpact: 'BLOCK_PUBLIC_RELEASE',
      check: 'DOCKER_CHECK',
      file: rel,
      title: 'Docker socket access is present.',
      detail: 'The project references /var/run/docker.sock or docker.sock.',
      rootCause: 'The app is requesting host Docker daemon access.',
      fix: 'Remove the docker.sock mount/reference. Use the Builder Sandbox/Podman API or normal application APIs instead.',
      autoFix: true,
    });
  }

  if (hasOperationalPrivileged(rel, text)) {
    push(findings, {
      id: `privileged:${rel}`,
      severity: 'critical',
      class: 'PRIVILEGED',
      operationImpact: 'BLOCK_PUBLIC_RELEASE',
      check: 'DOCKER_CHECK',
      file: rel,
      title: 'Privileged container mode is enabled.',
      detail: 'The container requests privileged host-level capabilities.',
      rootCause: 'Compose configuration grants more host access than a normal app needs.',
      fix: 'Remove privileged: true.',
      autoFix: true,
    });
  }

  if (/0\.0\.0\.0:\d+/.test(text) && /docker-compose/.test(rel)) {
    push(findings, {
      id: `port-exposure:${rel}`,
      severity: 'warning',
      class: 'PUBLIC_CONFIGURATION',
      operationImpact: 'CONTINUE_WITH_WARNING',
      check: 'PORT_EXPOSURE',
      file: rel,
      title: 'Compose publishes a host port on all interfaces.',
      detail: 'A 0.0.0.0 host binding can expose the service beyond the intended local SoloHost routing.',
      rootCause: 'The host port is bound to every network interface.',
      fix: 'Prefer 127.0.0.1 for the host binding when SoloHost routing does not require direct exposure.',
      autoFix: true,
    });
  }

  if (/\beval\s*\(/.test(text) || (/\bchild_process\b/.test(text) && /\bexec\s*\(/.test(text))) {
    push(findings, {
      id: `dynamic-exec:${rel}`,
      severity: 'warning',
      class: 'SENSITIVE_CREDENTIAL',
      operationImpact: 'CONTINUE_WITH_WARNING',
      check: 'DANGEROUS_COMMANDS',
      file: rel,
      title: 'Dynamic command execution was detected.',
      detail: 'eval or child_process.exec can execute arbitrary commands.',
      rootCause: 'The code uses dynamic command execution.',
      fix: 'Avoid eval and unconstrained exec. Use explicit allow-listed operations.',
      autoFix: false,
    });
  }
}

function hasOperationalDockerSocket(rel, text) {
  if (!/docker\.sock|\/var\/run\/docker\.sock/.test(text)) return false;
  // Documentation-only mentions are not operational mounts
  if (/\.(md|txt)$/i.test(rel)) return false;
  // Strip pure comment lines (# in YAML/Dockerfile/shell, // in JS/TS/Go) so disclaimers like
  // "# No privileged mode. No docker.sock." never trigger false-positive critical blocks.
  const activeText = String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
      return true;
    })
    .join('\n');
  if (!/docker\.sock|\/var\/run\/docker\.sock/.test(activeText)) return false;
  if (/(?:never\s+mount|do\s+not\s+mount|do\s+not\s+use|\bno\s+docker\.sock|without\s+docker\.sock|forbidden)/i.test(activeText)
    && !/volumes:|binds:|-\s*['"]?\/?var\/run\/docker\.sock|docker\.sock:/i.test(activeText)) {
    return false;
  }
  return /volumes:|binds:|-\s*['"]?\/?var\/run\/docker\.sock|docker\.sock:/.test(activeText) || /\.ya?ml$/i.test(rel) || /\.js$/i.test(rel);
}

function hasOperationalPrivileged(rel, text) {
  if (!/privileged:\s*true/.test(text)) return false;
  if (/\.(md|txt)$/i.test(rel)) return false;
  const activeText = String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('//') && !trimmed.startsWith('*');
    })
    .join('\n');
  return /^\s*privileged:\s*true\b/m.test(activeText);
}

function buildSecurityReport({ critical, warning, notices, findings }) {
  const rank = { critical: 0, warning: 1, notice: 2 };
  const sorted = [...(findings || [])].sort((a, b) => {
    const ra = a.operationImpact === 'BLOCK_PUBLIC_RELEASE' ? -1 : (rank[a.severity] ?? 3);
    const rb = b.operationImpact === 'BLOCK_PUBLIC_RELEASE' ? -1 : (rank[b.severity] ?? 3);
    return ra - rb;
  });
  const lines = ['APP BUILDER SECURITY REPORT'];
  lines.push(`blocking=${critical} warnings=${warning} notices=${notices || 0}`);
  for (const f of sorted.slice(0, 40)) {
    lines.push(`- [${f.severity}/${f.class || 'n/a'}/${f.operationImpact || 'n/a'}] ${f.file}: ${f.title}`);
    if (f.rootCause) lines.push(`  ROOT_CAUSE: ${f.rootCause}`);
    if (f.fix) lines.push(`  FIX: ${f.fix}`);
  }
  return lines.join('\n');
}
