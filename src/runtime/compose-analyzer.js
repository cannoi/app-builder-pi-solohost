/**
 * Hybrid Full-stack Preview Engine 4.0 — Compose Graph Static Analyzer (P4).
 * Parses docker-compose.yml / compose.yml YAML via the `yaml` package without executing
 * containers. Never sets compose_executed=true or production_deployment_verified=true.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import yaml from 'yaml';

export const COMPOSE_STRATEGIES = Object.freeze({
  A_NATIVE: 'STRATEGY_A_NATIVE',
  B_COMPAT_ADAPTER: 'STRATEGY_B_COMPAT_ADAPTER',
  C_REAL_CONTAINER_REQUIRED: 'STRATEGY_C_REAL_CONTAINER_REQUIRED',
});

const COMPOSE_CANDIDATES = [
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'SOLOHOST-docker-compose.yml',
  'solohost/docker-compose.yml',
];

function classifyServiceRole(name = '', def = {}) {
  const image = String(def?.image || '').toLowerCase();
  const svc = String(name || '').toLowerCase();
  const cmd = Array.isArray(def?.command) ? def.command.join(' ').toLowerCase() : String(def?.command || '').toLowerCase();
  if (/postgres|mysql|mariadb|mongo|cockroach|clickhouse|timescale/i.test(image) || /^(db|postgres|mysql|mariadb|mongo|database)$/.test(svc)) {
    return 'database';
  }
  if (/redis|valkey|memcached|keydb/i.test(image) || /^(redis|valkey|cache|memcached)$/.test(svc)) {
    return 'cache';
  }
  if (/nginx|caddy|traefik|haproxy|envoy/i.test(image) || /^(proxy|nginx|gateway|caddy|traefik)$/.test(svc)) {
    return 'proxy';
  }
  if (/worker|celery|bull|sidekiq|cron|queue/i.test(svc) || /worker|celery|queue/i.test(cmd)) {
    return 'worker';
  }
  return 'app';
}

function normalizeDependsOn(dependsOn) {
  if (!dependsOn) return [];
  if (Array.isArray(dependsOn)) {
    return dependsOn.map((d) => ({ target: String(d), condition: 'service_started' }));
  }
  if (typeof dependsOn === 'object') {
    return Object.entries(dependsOn).map(([target, meta]) => ({
      target,
      condition: String(meta?.condition || 'service_started'),
    }));
  }
  return [];
}

/**
 * Parse docker-compose YAML into a dependency graph + strategy classification.
 * Returns null if no compose file exists in sourceDir.
 */
export async function parseComposeGraph(sourceDir) {
  if (!sourceDir) return null;
  let relFile = null;
  let raw = null;
  for (const cand of COMPOSE_CANDIDATES) {
    try {
      raw = await fs.readFile(path.join(sourceDir, cand), 'utf8');
      relFile = cand;
      break;
    } catch {
      /* next candidate */
    }
  }
  if (!raw || !relFile) return null;

  let doc = null;
  let parseError = null;
  try {
    doc = yaml.parse(raw);
  } catch (err) {
    parseError = String(err?.message || err).slice(0, 240);
  }

  if (!doc || typeof doc !== 'object' || !doc.services || typeof doc.services !== 'object') {
    return {
      file: relFile,
      valid: false,
      parseError: parseError || 'No services map in compose YAML',
      services: [],
      edges: [],
      forbidden: [],
      strategy: COMPOSE_STRATEGIES.C_REAL_CONTAINER_REQUIRED,
      compose_executed: false,
      execution_status: 'STATIC_ANALYSIS_ONLY',
      production_deployment_verified: false,
      summary: parseError ? `Invalid compose YAML (${parseError})` : 'Compose file contains no services',
    };
  }

  const services = [];
  const edges = [];
  const forbidden = [];

  for (const [name, defRaw] of Object.entries(doc.services)) {
    const def = defRaw && typeof defRaw === 'object' ? defRaw : {};
    const volumes = Array.isArray(def.volumes) ? def.volumes.map((v) => (typeof v === 'string' ? v : `${v?.source || ''}:${v?.target || ''}`)) : [];
    const usesDockerSock = volumes.some((v) => /\/var\/run\/docker\.sock/i.test(v));
    const isPrivileged = def.privileged === true;
    const isHostNetwork = String(def.network_mode || '').toLowerCase() === 'host';
    const deps = normalizeDependsOn(def.depends_on);
    const role = classifyServiceRole(name, def);

    if (isPrivileged) forbidden.push({ service: name, issue: 'privileged_mode_forbidden' });
    if (usesDockerSock) forbidden.push({ service: name, issue: 'docker_socket_forbidden' });
    if (isHostNetwork) forbidden.push({ service: name, issue: 'host_network_forbidden' });

    for (const dep of deps) {
      edges.push({ from: name, to: dep.target, condition: dep.condition });
    }

    services.push({
      name,
      role,
      image: def.image || null,
      build: def.build || null,
      ports: Array.isArray(def.ports)
        ? def.ports.map((p) => (p && typeof p === 'object'
          ? `${p.host_ip ? `${p.host_ip}:` : ''}${p.published ?? ''}:${p.target ?? ''}${p.protocol && p.protocol !== 'tcp' ? `/${p.protocol}` : ''}`
          : String(p)))
        : [],
      volumes,
      depends_on: deps.map((d) => d.target),
      privileged: isPrivileged,
      uses_docker_sock: usesDockerSock,
      network_mode: def.network_mode || null,
    });
  }

  const infraServices = services.filter((s) => s.role === 'database' || s.role === 'cache');
  const runtimeServices = services.filter((s) => s.role !== 'database' && s.role !== 'cache');
  const multiRuntime = runtimeServices.length > 1 || services.some((s) => s.role === 'worker' || s.role === 'proxy');
  const customBuildCount = services.filter((s) => Boolean(s.build)).length;

  let strategy = COMPOSE_STRATEGIES.A_NATIVE;
  if (forbidden.length > 0 || multiRuntime || customBuildCount > 1 || services.length >= 3) {
    strategy = COMPOSE_STRATEGIES.C_REAL_CONTAINER_REQUIRED;
  } else if (infraServices.length > 0) {
    strategy = COMPOSE_STRATEGIES.B_COMPAT_ADAPTER;
  }

  return {
    file: relFile,
    valid: true,
    parseError: null,
    services,
    edges,
    forbidden,
    strategy,
    compose_executed: false,
    execution_status: 'STATIC_ANALYSIS_ONLY',
    production_deployment_verified: false,
    summary: `Parsed ${services.length} compose service(s) (${relFile}) → ${strategy} [static YAML analysis only, containers not executed]`,
  };
}

export default {
  COMPOSE_STRATEGIES,
  parseComposeGraph,
};
