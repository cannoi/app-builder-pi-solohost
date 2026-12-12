/**
 * SoloHost Package Validator — static contract checks (not live deployment).
 * Distinguishes configuration validation from actual image execution.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

async function readText(file) {
  try { return await fs.readFile(file, 'utf8'); } catch { return null; }
}

/**
 * @returns {{ ok: boolean, checks: Array, mode: 'static_config', summary: string }}
 */
export async function validateSoloHostPackage(sourceDir) {
  const checks = [];
  const push = (name, pass, detail = '') => checks.push({ name, pass: Boolean(pass), detail });

  const dockerfile = await readText(path.join(sourceDir, 'Dockerfile'));
  push('dockerfile_present', Boolean(dockerfile), dockerfile ? 'Dockerfile found' : 'Missing Dockerfile');

  const compose =
    (await readText(path.join(sourceDir, 'docker-compose.yml'))) ||
    (await readText(path.join(sourceDir, 'SOLOHOST-docker-compose.yml')));
  push('compose_present', Boolean(compose), compose ? 'compose found' : 'Missing docker-compose.yml');

  if (compose) {
    push('pi_ui_primary', /pi\.ui\.primary\s*:\s*["']?true["']?/i.test(compose), 'pi.ui.primary: "true"');
    push('no_privileged', !/privileged\s*:\s*true/i.test(compose), 'privileged mode forbidden');
    push('no_docker_socket', !/\/var\/run\/docker\.sock/i.test(compose), 'docker.sock forbidden');
    push('named_volume_or_bind', /volumes\s*:/i.test(compose), 'volumes section present');
    push('port_mapping', /\d+:\d+/.test(compose) || /ports\s*:/i.test(compose), 'ports mapping');
  }

  const configOpts =
    (await readText(path.join(sourceDir, 'config_options.yml'))) ||
    (await readText(path.join(sourceDir, 'SOLOHOST-config_options.yml')));
  push('config_options', Boolean(configOpts), configOpts ? 'config_options.yml found' : 'optional/missing');

  if (dockerfile) {
    push('exposes_or_listens', /EXPOSE\s+\d+/i.test(dockerfile) || /8080|3000|5000/.test(dockerfile), 'EXPOSE/port hint');
    push('no_host_network', !/network_mode\s*:\s*host/i.test(compose || ''), 'avoid host network');
  }

  const failed = checks.filter((c) => !c.pass && c.name !== 'config_options');
  return {
    ok: failed.length === 0,
    mode: 'static_config',
    production_deployment_verified: false, // static only — never claim live deploy
    checks,
    summary: failed.length
      ? `SoloHost static validation failed: ${failed.map((f) => f.name).join(', ')}`
      : 'SoloHost static package contract checks passed (not a live deployment proof)',
  };
}

export default { validateSoloHostPackage };
