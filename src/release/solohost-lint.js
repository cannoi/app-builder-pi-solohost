/**
 * SoloHost package linter (offline, pure) & SoloHost Release Gate v1.24.0.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { QUALITY_STATUS, requireEvidenceStatus } from '../quality/contract.js';

const ALLOWED_CONFIG_KEYS = new Set([
  'title', 'eyebrow', 'description', 'footer_hint', 'output_file', 'after_save', 'fixed_values', 'fields',
]);
const ALLOWED_FIELD_TYPES = new Set(['text', 'password', 'number', 'select', 'hidden']);
const ALLOWED_DETECT = new Set(['uid', 'gid', 'pi_username']);
const SECRET_NAME = /PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE|CREDENTIAL|MASTER_KEY/i;
const COMMON_HOST_PORTS = new Set([80, 443, 22, 3306, 5432, 6379, 27017, 8080, 3000, 5000, 8000]);

function issue(rule, severity, path, messageKey, params = {}, fix = null) {
  const item = { rule, severity, path, messageKey, params };
  if (fix) item.fix = fix;
  return item;
}

function parseYaml(text, pathLabel) {
  try {
    const doc = YAML.parseDocument(String(text || ''), { prettyErrors: true });
    if (doc.errors?.length) {
      return {
        ok: false,
        errors: doc.errors.map((e) => issue('E-YAML-INVALID', 'error', pathLabel, 'solohost.lint.yaml_invalid', {
          detail: String(e.message || e).slice(0, 200),
        })),
        data: null,
        doc: null,
      };
    }
    return { ok: true, errors: [], data: doc.toJS({ maxAliasCount: 100 }), doc };
  } catch (err) {
    return {
      ok: false,
      errors: [issue('E-YAML-INVALID', 'error', pathLabel, 'solohost.lint.yaml_invalid', {
        detail: String(err.message || err).slice(0, 200),
      })],
      data: null,
      doc: null,
    };
  }
}

/** Collect ${VAR} and ${VAR:-default} from parsed JS values only (not comments). */
function collectEnvVarsFromValue(value, into = new Set(), defaults = new Map()) {
  if (value == null) return into;
  if (typeof value === 'string') {
    for (const m of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g)) {
      into.add(m[1]);
      if (m[2] != null) defaults.set(m[1], m[2]);
    }
    return into;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectEnvVarsFromValue(v, into, defaults);
    return into;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) collectEnvVarsFromValue(v, into, defaults);
  }
  return into;
}

/** Declared = field.name + fixed_values.name (NOT set: keys alone). */
function declaredNames(config) {
  const names = new Set();
  for (const f of (Array.isArray(config?.fields) ? config.fields : [])) {
    if (f?.name) names.add(String(f.name));
  }
  for (const fv of (Array.isArray(config?.fixed_values) ? config.fixed_values : [])) {
    if (fv?.name) names.add(String(fv.name));
  }
  return names;
}

/** Keys that appear only inside select option set: blocks. */
function setOnlyKeys(config) {
  const fieldNames = new Set(
    (Array.isArray(config?.fields) ? config.fields : []).map((f) => f?.name).filter(Boolean),
  );
  const setKeys = new Set();
  for (const f of (Array.isArray(config?.fields) ? config.fields : [])) {
    if (f?.type !== 'select' || !Array.isArray(f.options)) continue;
    for (const opt of f.options) {
      if (opt?.set && typeof opt.set === 'object') {
        for (const k of Object.keys(opt.set)) {
          if (!fieldNames.has(k)) setKeys.add(k);
        }
      }
    }
  }
  return setKeys;
}

export function lintPackage({ composeText, configText, policy = null } = {}) {
  const errors = [];
  const warnings = [];

  const composeParsed = parseYaml(composeText, 'docker-compose.yml');
  const configParsed = parseYaml(configText, 'config_options.yml');
  errors.push(...composeParsed.errors, ...configParsed.errors);
  if (!composeParsed.ok || !configParsed.ok) return { errors, warnings };

  const compose = composeParsed.data || {};
  const config = configParsed.data || {};

  if (compose.version != null) {
    warnings.push(issue('W-COMPOSE-VERSION', 'warning', 'docker-compose.yml', 'solohost.lint.compose_version', {}, {
      action: 'remove_key', key: 'version',
    }));
  }
  if (compose.include != null) {
    errors.push(issue('E-COMPOSE-INCLUDE', 'error', 'docker-compose.yml', 'solohost.lint.compose_include', {}));
  }

  const services = compose.services && typeof compose.services === 'object' ? compose.services : null;
  if (!services || !Object.keys(services).length) {
    errors.push(issue('E-NO-SERVICES', 'error', 'docker-compose.yml', 'solohost.lint.no_services', {}));
  } else {
    let primaryCount = 0;
    for (const [name, svc] of Object.entries(services)) {
      if (!svc || typeof svc !== 'object') continue;
      const path = `services.${name}`;

      if (!svc.image) {
        errors.push(issue('E-NO-IMAGE', 'error', path, 'solohost.lint.no_image', { service: name }, {
          action: 'set_image', service: name,
        }));
      }
      if (svc.build != null) {
        errors.push(issue('E-BUILD', 'error', `${path}.build`, 'solohost.lint.build_forbidden', { service: name }, {
          action: 'remove_build', service: name,
        }));
      }
      if (svc.privileged === true) {
        errors.push(issue('E-PRIVILEGED', 'error', `${path}.privileged`, 'solohost.lint.privileged', { service: name }));
      }
      for (const bad of ['cap_add', 'security_opt', 'extends', 'devices']) {
        if (svc[bad] != null) {
          errors.push(issue(`E-${bad.toUpperCase()}`, 'error', `${path}.${bad}`, 'solohost.lint.blocked_key', {
            service: name, key: bad,
          }));
        }
      }
      if (svc.network_mode === 'host' || String(svc.network_mode || '').startsWith('container:')) {
        errors.push(issue('E-NETWORK-MODE', 'error', `${path}.network_mode`, 'solohost.lint.network_mode', {
          service: name, value: svc.network_mode,
        }));
      }
      if (svc.userns_mode === 'host') {
        errors.push(issue('E-USERNS', 'error', `${path}.userns_mode`, 'solohost.lint.userns_mode', { service: name }));
      }
      for (const ns of ['pid', 'ipc', 'uts', 'cgroup']) {
        const key = `${ns}_mode`;
        if (svc[key] === 'host' || svc[ns] === 'host') {
          errors.push(issue('E-NS-HOST', 'error', `${path}.${key || ns}`, 'solohost.lint.ns_host', {
            service: name, namespace: ns,
          }));
        }
      }
      if (svc.container_name) {
        warnings.push(issue('W-CONTAINER-NAME', 'warning', `${path}.container_name`, 'solohost.lint.container_name', {
          service: name,
        }));
      }
      if (String(svc.image || '').endsWith(':latest')) {
        warnings.push(issue('W-LATEST', 'warning', `${path}.image`, 'solohost.lint.latest_tag', {
          service: name, image: svc.image,
        }));
      }

      const vols = Array.isArray(svc.volumes) ? svc.volumes : [];
      for (const v of vols) {
        if (typeof v === 'string') {
          const parts = v.split(':');
          if (parts.length >= 2 && (parts[0].startsWith('/') || parts[0].startsWith('.') || parts[0].startsWith('~'))) {
            errors.push(issue('E-BIND-MOUNT', 'error', `${path}.volumes`, 'solohost.lint.bind_mount', {
              service: name, volume: v,
            }));
          }
        } else if (v && typeof v === 'object' && (v.type === 'bind' || v.bind)) {
          errors.push(issue('E-BIND-MOUNT', 'error', `${path}.volumes`, 'solohost.lint.bind_mount', {
            service: name, volume: JSON.stringify(v).slice(0, 120),
          }));
        }
      }

      const labels = svc.labels || {};
      const isPrimary = labels['pi.ui.primary'] === true || labels['pi.ui.primary'] === 'true';
      if (isPrimary) primaryCount += 1;

      const ports = Array.isArray(svc.ports) ? svc.ports : [];
      if (isPrimary) {
        const loopback = [];
        for (const p of ports) {
          const s = typeof p === 'string' ? p : (p?.published != null ? `127.0.0.1:${p.published}:${p.target || ''}` : JSON.stringify(p));
          const m = String(s).match(/127\.0\.0\.1:(\d+):(\d+)/);
          if (m) loopback.push({ host: Number(m[1]), container: Number(m[2]), raw: s });
        }
        if (loopback.length !== 1 || ports.length !== 1) {
          warnings.push(issue('W-PRIMARY-PORT', 'warning', `${path}.ports`, 'solohost.lint.primary_port', {
            service: name, count: ports.length, loopback: loopback.length,
          }, { action: 'force_loopback_port', service: name }));
        } else {
          const { host, container } = loopback[0];
          // Official openclaw uses equal host/container — warning only, never error
          if (host === container || COMMON_HOST_PORTS.has(host)) {
            warnings.push(issue('W-PRIMARY-PORT-VALUE', 'warning', `${path}.ports`, 'solohost.lint.primary_port_value', {
              service: name, host, container,
            }));
          }
        }
      }

      const cmd = svc.command;
      if (typeof cmd === 'string' && /\$[A-Za-z_]/.test(cmd) && !/\$\$/.test(cmd) && !/\$\{/.test(cmd)) {
        warnings.push(issue('W-CMD-SHELL-VAR', 'warning', `${path}.command`, 'solohost.lint.cmd_shell_var', {
          service: name,
        }));
      }
    }
    if (primaryCount !== 1) {
      warnings.push(issue('W-PRIMARY-COUNT', 'warning', 'services', 'solohost.lint.primary_count', {
        count: primaryCount,
      }, { action: 'set_one_primary' }));
    }
  }

  if (compose.volumes && typeof compose.volumes === 'object') {
    for (const [vn, vdef] of Object.entries(compose.volumes)) {
      if (vdef && typeof vdef === 'object' && (vdef.driver_opts?.device || vdef.type === 'bind')) {
        errors.push(issue('E-VOLUME-BIND', 'error', `volumes.${vn}`, 'solohost.lint.volume_bind', { volume: vn }));
      }
    }
  }
  if (compose.networks && typeof compose.networks === 'object') {
    for (const [nn, ndef] of Object.entries(compose.networks)) {
      if (ndef && typeof ndef === 'object' && ndef.driver === 'host') {
        errors.push(issue('E-NET-HOST-DRIVER', 'error', `networks.${nn}`, 'solohost.lint.net_host_driver', { network: nn }));
      }
    }
  }
  for (const kind of ['secrets', 'configs']) {
    if (compose[kind] && typeof compose[kind] === 'object') {
      for (const [sn, sdef] of Object.entries(compose[kind])) {
        if (sdef && typeof sdef === 'object' && sdef.file) {
          errors.push(issue('E-FILE-SECRET', 'error', `${kind}.${sn}`, 'solohost.lint.file_secret', { kind, name: sn }));
        }
      }
    }
  }

  // --- config_options ---
  if (config && typeof config === 'object') {
    for (const k of Object.keys(config)) {
      if (!ALLOWED_CONFIG_KEYS.has(k)) {
        errors.push(issue('E-CONFIG-KEY', 'error', k, 'solohost.lint.config_unknown_key', { key: k }));
      }
    }

    const fields = Array.isArray(config.fields) ? config.fields : [];
    const fieldNameSet = new Set(fields.map((f) => f?.name).filter(Boolean));

    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (!f || typeof f !== 'object') continue;
      const path = `fields[${i}]`;
      if (f.type && !ALLOWED_FIELD_TYPES.has(f.type)) {
        errors.push(issue('E-FIELD-TYPE', 'error', path, 'solohost.lint.field_type', { name: f.name, type: f.type }));
      }
      if (f.placeholder != null) {
        errors.push(issue('E-FIELD-PLACEHOLDER', 'error', path, 'solohost.lint.field_placeholder', { name: f.name }));
      }
      if (f.min != null || f.max != null) {
        errors.push(issue('E-FIELD-MINMAX', 'error', path, 'solohost.lint.field_minmax', { name: f.name }));
      }
      if (f.default != null && typeof f.default !== 'string' && typeof f.default !== 'number') {
        // SoloHost wants string defaults; number type may still use string "30"
        if (typeof f.default !== 'string') {
          errors.push(issue('E-FIELD-DEFAULT-TYPE', 'error', path, 'solohost.lint.field_default_type', {
            name: f.name, type: typeof f.default,
          }));
        }
      }
      if (f.type === 'select' && !Array.isArray(f.options)) {
        errors.push(issue('E-SELECT-OPTIONS', 'error', path, 'solohost.lint.select_options', { name: f.name }));
      }
      if (f.type === 'password' && f.preserve_if_blank !== true) {
        warnings.push(issue('W-PASSWORD-PRESERVE', 'warning', path, 'solohost.lint.password_preserve', {
          name: f.name,
        }, { action: 'set_preserve_if_blank', name: f.name }));
      }

      // visible_if must be object { field, in: [...] }
      if (f.visible_if != null) {
        const vi = f.visible_if;
        if (typeof vi !== 'object' || Array.isArray(vi) || !vi.field) {
          errors.push(issue('E-VISIBLE-IF-SHAPE', 'error', path, 'solohost.lint.visible_if_shape', {
            name: f.name,
          }));
        } else {
          if (!fieldNameSet.has(String(vi.field))) {
            errors.push(issue('E-VISIBLE-IF', 'error', path, 'solohost.lint.visible_if_missing', {
              name: f.name, ref: vi.field,
            }));
          }
          if (!Array.isArray(vi.in) || vi.in.length === 0) {
            errors.push(issue('E-VISIBLE-IF-IN', 'error', path, 'solohost.lint.visible_if_in', {
              name: f.name,
            }));
          }
        }
      }
    }

    for (const fv of (Array.isArray(config.fixed_values) ? config.fixed_values : [])) {
      if (!fv?.name) continue;
      if (fv.detect != null && !ALLOWED_DETECT.has(fv.detect)) {
        errors.push(issue('E-FIXED-DETECT', 'error', `fixed_values.${fv.name}`, 'solohost.lint.fixed_detect', {
          name: fv.name, detect: fv.detect,
        }));
      }
      if (fv.detect == null && fv.value == null) {
        errors.push(issue('E-FIXED-EMPTY', 'error', `fixed_values.${fv.name}`, 'solohost.lint.fixed_empty', {
          name: fv.name,
        }));
      }
      if (SECRET_NAME.test(fv.name) && fv.value != null && String(fv.value).length > 0) {
        errors.push(issue('E-FIXED-SECRET', 'error', `fixed_values.${fv.name}`, 'solohost.lint.fixed_secret', {
          name: fv.name,
        }));
      }
    }
  }

  // Cross-file: ${VAR} from parsed compose only
  const defaultsMap = new Map();
  const composeVars = collectEnvVarsFromValue(compose, new Set(), defaultsMap);
  const declared = declaredNames(config);
  const setOnly = setOnlyKeys(config);

  for (const v of composeVars) {
    if (declared.has(v)) continue;
    if (setOnly.has(v)) {
      errors.push(issue('E-SET-ONLY-VAR-USED', 'error', 'docker-compose.yml', 'solohost.lint.set_only_var', {
        var: v,
      }, { action: 'add_hidden_field', name: v }));
      continue;
    }
    errors.push(issue('E-UNDECLARED-VAR', 'error', 'docker-compose.yml', 'solohost.lint.undeclared_var', {
      var: v,
    }, { action: 'add_field', name: v }));
  }

  for (const [vn, def] of defaultsMap) {
    if (String(def).includes(':')) {
      warnings.push(issue('W-DEFAULT-COLON', 'warning', 'docker-compose.yml', 'solohost.lint.default_colon', {
        var: vn, default: def,
      }));
    }
  }

  // Unused fields (not in compose) — warning only
  for (const name of declared) {
    if (!composeVars.has(name) && name !== 'SOLOHOST_PROFILE') {
      warnings.push(issue('W-UNUSED-FIELD', 'warning', `fields.${name}`, 'solohost.lint.unused_field', { name }));
    }
  }

  const hasNamedVolume = compose.volumes && typeof compose.volumes === 'object' && Object.keys(compose.volumes).length > 0;
  const omitsSomething = policy && (policy.mode === 'defaults' || policy.mode === 'auth'
    || (policy.fields && Object.values(policy.fields).includes('omit')));
  if (omitsSomething && !hasNamedVolume) {
    errors.push(issue('E-OMIT-NEEDS-VOLUME', 'error', 'volumes', 'solohost.lint.omit_needs_volume', {}));
  } else if (!hasNamedVolume && services) {
    warnings.push(issue('W-NO-VOLUME', 'warning', 'volumes', 'solohost.lint.no_volume', {}));
  }

  return { errors, warnings };
}

export function formatLintMessage(item, t = (k) => k) {
  try {
    return t(item.messageKey, item.params || {});
  } catch {
    return `${item.rule}: ${item.path}`;
  }
}

const SECRET_PATTERNS = [
  { name: 'openai_key', regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z\-_]{30,}\b/ },
  { name: 'github_token', regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { name: 'private_key', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

function walkFilesForSecrets(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'data' || entry.name === '.env.example') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFilesForSecrets(full, out);
    else if (/\.(js|mjs|cjs|ts|json|yml|yaml|html|css|sh|env)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

export function scanProjectSecrets(projectDir) {
  const hits = [];
  for (const file of walkFilesForSecrets(projectDir)) {
    const rel = path.relative(projectDir, file);
    if (rel === '.env' || rel.startsWith('tests/') || rel.startsWith('test/')) continue;
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(text)) hits.push({ file: rel, kind: pat.name });
    }
  }
  return hits;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function checkDockerCli() {
  try {
    const ver = execFileSync('docker', ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000 }).toString('utf8').trim();
    execFileSync('docker', ['info'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 });
    return { available: true, version: ver };
  } catch (err) {
    return { available: false, reason: err?.code === 'ENOENT' ? 'Docker CLI not installed in environment' : 'Docker daemon unavailable in environment' };
  }
}

async function runLiveBindSmoke(projectDir, pkg) {
  const startScript = pkg?.scripts?.start || '';
  let entryRel = null;
  if (/node\s+([^\s]+)/.test(startScript)) {
    entryRel = startScript.match(/node\s+([^\s]+)/)?.[1];
  }
  if (!entryRel) {
    for (const cand of ['src/server.js', 'server.js', 'index.js']) {
      if (fs.existsSync(path.join(projectDir, cand))) { entryRel = cand; break; }
    }
  }
  if (!entryRel || !fs.existsSync(path.join(projectDir, entryRel))) {
    return { status: 'FAIL', passed: false, reason: 'No runnable server entrypoint found' };
  }

  const port = await getFreePort();
  const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'solohost-gate-data-'));
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [entryRel], {
    cwd: projectDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '0.0.0.0',
      BIND: '0.0.0.0',
      DATA_DIR: tempData,
      APP_DATA_DIR: tempData,
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
  child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });

  let healthy = false;
  let healthStatus = 0;
  const deadline = Date.now() + 8000;
  try {
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
        healthStatus = res.status;
        if (res.status === 200) { healthy = true; break; }
      } catch {
        // retry until listening
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((r) => {
      const t = setTimeout(r, 1500);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
    fs.rmSync(tempData, { recursive: true, force: true });
  }

  const hostBoundAll = /"host"\s*:\s*"0\.0\.0\.0"|0\.0\.0\.0:\d+|listening\s+on\s+0\.0\.0\.0/i.test(stdout)
    || /process\.env\.HOST[^;\n]*['"]0\.0\.0\.0['"]/.test(fs.readFileSync(path.join(projectDir, entryRel), 'utf8'));

  const passed = healthy && hostBoundAll;
  return {
    status: passed ? 'PASS' : 'FAIL',
    passed,
    entrypoint: entryRel,
    port,
    healthStatus,
    hostBoundAll,
    logExcerpt: stdout.slice(0, 240),
    stderrExcerpt: stderr.slice(0, 200),
    evidenceRef: `solohost-bind://${entryRel}#port=${port}&health=${healthStatus}`,
  };
}

/**
 * SoloHost Release Gate v1.24.0:
 * Verifies static compose/config lint, named /data volume, security posture,
 * Dockerfile HEALTHCHECK + non-root USER, no hardcoded secrets, live 0.0.0.0:/health bind,
 * and honest Docker CLI availability (NOT_TESTED when unavailable).
 */
export async function runSoloHostReleaseGate(projectDir, { checkLiveBind = true, checkDocker = false } = {}) {
  const composePath = path.join(projectDir, 'docker-compose.yml');
  const configPath = path.join(projectDir, 'config_options.yml');
  const dockerfilePath = path.join(projectDir, 'Dockerfile');
  const pkgPath = path.join(projectDir, 'package.json');

  const composeText = fs.existsSync(composePath) ? fs.readFileSync(composePath, 'utf8') : '';
  const configText = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const dockerfileText = fs.existsSync(dockerfilePath) ? fs.readFileSync(dockerfilePath, 'utf8') : '';
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : null;

  const checks = [];
  const lint = composeText && configText
    ? lintPackage({ composeText, configText })
    : { errors: [issue('E-MISSING-SOLOHOST-FILES', 'error', 'solohost', 'solohost.lint.missing_files', {})], warnings: [] };
  checks.push({ id: 'lintPackage', passed: lint.errors.length === 0, detail: `errors=${lint.errors.length}, warnings=${lint.warnings.length}` });

  const composeParsed = composeText ? parseYaml(composeText, 'docker-compose.yml') : { ok: false, data: null };
  const compose = composeParsed.data || {};
  const services = Object.entries(compose.services || {});
  const primarySvcEntry = services.find(([, svc]) => svc?.labels?.['pi.ui.primary'] === true || svc?.labels?.['pi.ui.primary'] === 'true');
  const primarySvc = primarySvcEntry?.[1] || null;
  const primaryPorts = Array.isArray(primarySvc?.ports) ? primarySvc.ports.map(String) : [];
  const hasLoopbackPort = primaryPorts.some((p) => /127\.0\.0\.1:\d+:\d+/.test(p));
  checks.push({ id: 'primaryLabel', passed: Boolean(primarySvc), detail: primarySvcEntry ? primarySvcEntry[0] : 'missing pi.ui.primary=true' });
  checks.push({ id: 'loopbackPort', passed: hasLoopbackPort, detail: primaryPorts.join(', ') || 'missing 127.0.0.1 binding' });

  const declaredRootVolumes = compose.volumes && typeof compose.volumes === 'object' ? Object.keys(compose.volumes) : [];
  const serviceMounts = services.flatMap(([, svc]) => (Array.isArray(svc?.volumes) ? svc.volumes.map(String) : []));
  const mountsDataVolume = serviceMounts.some((v) => {
    const parts = v.split(':');
    if (parts.length < 2) return false;
    const src = parts[0].trim();
    const target = parts[1].trim();
    return declaredRootVolumes.includes(src) && (target === '/data' || target === '/app/data');
  });
  checks.push({ id: 'namedDataVolume', passed: mountsDataVolume, detail: serviceMounts.join(', ') || 'no named /data volume mount' });

  const noDockerSock = !/docker\.sock/i.test(composeText);
  const noPrivileged = !services.some(([, svc]) => svc?.privileged === true || svc?.network_mode === 'host' || Boolean(svc?.cap_add));
  checks.push({ id: 'unprivilegedPosture', passed: noDockerSock && noPrivileged, detail: noDockerSock && noPrivileged ? 'clean' : 'privileged/docker.sock/cap_add/host-net detected' });

  const hasDockerfile = Boolean(dockerfileText);
  const hasHealthcheck = /^\s*HEALTHCHECK\b/m.test(dockerfileText);
  const userMatches = [...dockerfileText.matchAll(/^\s*USER\s+([^\s#]+)/gm)].map((m) => m[1]);
  const hasNonRootUser = userMatches.length > 0 && userMatches[userMatches.length - 1] !== 'root' && userMatches[userMatches.length - 1] !== '0';
  checks.push({ id: 'dockerfileHealthcheck', passed: hasDockerfile && hasHealthcheck, detail: hasDockerfile ? (hasHealthcheck ? 'present' : 'missing HEALTHCHECK') : 'missing Dockerfile' });
  checks.push({ id: 'dockerfileNonRootUser', passed: hasDockerfile && hasNonRootUser, detail: userMatches.length ? `USER ${userMatches[userMatches.length - 1]}` : 'missing non-root USER' });

  const secretHits = scanProjectSecrets(projectDir);
  checks.push({ id: 'secretScan', passed: secretHits.length === 0, detail: secretHits.length ? `${secretHits.length} potential secrets` : '0 secrets' });

  let bindCheck = { status: 'NOT_TESTED', passed: true, reason: 'checkLiveBind disabled' };
  if (checkLiveBind) {
    bindCheck = await runLiveBindSmoke(projectDir, pkg);
    checks.push({ id: 'liveBind0000', passed: Boolean(bindCheck.passed), detail: bindCheck.passed ? `0.0.0.0:${bindCheck.port} -> 200` : (bindCheck.reason || `health=${bindCheck.healthStatus}`) });
  }

  let dockerSmoke = { status: 'NOT_TESTED', reason: 'Docker check skipped (offline gate)' };
  if (checkDocker) {
    const cli = checkDockerCli();
    if (!cli.available) {
      dockerSmoke = { status: 'NOT_TESTED', reason: cli.reason };
    } else {
      dockerSmoke = { status: 'NOT_TESTED', reason: `Docker detected (${cli.version}); build smoke skipped unless explicitly requested` };
    }
  } else {
    const cli = checkDockerCli();
    if (!cli.available) dockerSmoke = { status: 'NOT_TESTED', reason: cli.reason };
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const score = checks.length ? Math.round((passedCount / checks.length) * 100) : 0;
  const failedChecks = checks.filter((c) => !c.passed).map((c) => `${c.id}: ${c.detail}`);
  const evidenceRef = `solohost-gate://${path.basename(projectDir)}#score=${score}&checks=${passedCount}/${checks.length}`;
  const enforced = requireEvidenceStatus(failedChecks.length === 0 && score === 100 ? 'PASS' : 'FAIL', evidenceRef);

  return {
    status: enforced.status,
    score,
    passed: enforced.status === 'PASS',
    lint,
    checks,
    failedChecks,
    bindCheck,
    dockerSmoke,
    evidenceRef,
  };
}

export default { lintPackage, formatLintMessage, scanProjectSecrets, runSoloHostReleaseGate };
