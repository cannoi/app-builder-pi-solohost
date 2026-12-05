import fs from 'node:fs/promises';
import path from 'node:path';
import { writeSafeFile, listFiles } from '../utils/fsx.js';
import { detectContainerPort } from './solohost.js';
import { hashPort } from './solohost-port.js';
import { dockerfileForProject } from '../docker/runner.js';
import { flattenImportedTree, normalizeRootDockerfile } from '../projects/importer.js';

/**
 * Prepare only deterministic SoloHost release files that are missing.
 * Existing application files are never overwritten here.
 */
export async function prepareReleaseContract({ sourceDir, owner, repo, version = '0.1.0', project = {} } = {}) {
  const changed = [];
  await flattenImportedTree(sourceDir).catch(() => {});
  const promoted = await normalizeRootDockerfile(sourceDir).catch(() => ({ ok: false, promoted: false }));
  if (promoted?.promoted) changed.push('Dockerfile');

  let files = await listFiles(sourceDir).catch(() => []);

  if (!files.includes('Dockerfile')) {
    const rawPkg = await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8').catch(() => null);
    let packageJson = null;
    if (rawPkg) {
      try { packageJson = JSON.parse(rawPkg); } catch { packageJson = null; }
    }
    const recognizable = Boolean(
      packageJson
      || files.some((f) => ['index.html', 'public/index.html', 'dist/index.html', 'build/index.html', 'www/index.html', 'requirements.txt', 'pyproject.toml', 'app.py', 'main.py', 'server.py', 'manage.py', 'go.mod', 'main.go', 'index.php', 'public/index.php', 'composer.json', 'server.js', 'index.js', 'app.js', 'src/server.js', 'src/index.js'].includes(f))
    );
    if (recognizable) {
      await writeSafeFile(sourceDir, 'Dockerfile', dockerfileForProject({ packageJson, sourceDir, files }));
      changed.push('Dockerfile');
      files = [...files, 'Dockerfile'];
    }
  }

  const hasCompose = files.includes('docker-compose.yml') || files.includes('solohost/docker-compose.yml');

  if (!hasCompose) {
    const safeOwner = safePart(owner, 'OWNER');
    const safeRepo = safePart(repo || project.slug, 'app');
    const safeVersion = safePart(version, 'latest');
    const containerPort = Number(await detectContainerPort(sourceDir)) || 8080;
    const hostPort = hashPort(project?.slug || safeRepo);
    const image = `ghcr.io/${safeOwner}/${safeRepo}:${safeVersion}`;
    const compose = `services:\n  app:\n    image: ${image}\n    restart: unless-stopped\n    labels:\n      pi.ui.primary: "true"\n    ports:\n      - "127.0.0.1:${hostPort}:${containerPort}"\n    environment:\n      - PORT=${containerPort}\n`;
    await writeSafeFile(sourceDir, 'docker-compose.yml', compose);
    changed.push('docker-compose.yml');
  }

  return {
    ok: true,
    changed,
    created: changed,
    notes: changed.length ? ['Created only the missing SoloHost release files.'] : [],
  };
}

function safePart(value, fallback) {
  const clean = String(value || '').trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '');
  return clean || fallback;
}
