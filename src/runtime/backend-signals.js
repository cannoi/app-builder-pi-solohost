import fs from 'node:fs/promises';
import path from 'node:path';

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

export async function detectBackendApiSignals(sourcePath) {
  let hasSoloHostFiles = false;
  let hasApiRoutes = false;
  let hasCrudRoutes = false;
  let hasBlueprint = false;
  for (const f of ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'SOLOHOST-docker-compose.yml']) {
    if (await exists(path.join(sourcePath, f))) {
      hasSoloHostFiles = true;
      break;
    }
  }
  for (const bp of ['blueprint.json', 'metadata/blueprint.json']) {
    if (await exists(path.join(sourcePath, bp))) {
      hasBlueprint = true;
      break;
    }
  }
  // A blueprint describes desired behavior; it does not prove that an API
  // route exists. Only inspect executable source files for route evidence.
  for (const rel of ['server.js', 'src/server.js', 'index.js', 'src/index.js', 'app.js', 'src/app.js', 'src/index.ts', 'src/server.ts']) {
    try {
      const txt = await fs.readFile(path.join(sourcePath, rel), 'utf8');
      if (/\/api\/[a-z0-9_:-]+/i.test(txt)) {
        hasApiRoutes = true;
      }
      if (/\/api\/(?:items|tasks|todos|notes|orders|products|users|contacts|records|posts|entries|bookings|invoices|categories)\b/i.test(txt)) {
        hasCrudRoutes = true;
      }
    } catch { /* next */ }
  }
  return { hasSoloHostFiles, hasApiRoutes, hasCrudRoutes, hasBlueprint };
}

/** Decide whether Backend QA applies from explicit contract + executable source evidence.
 * Blueprint presence alone is never proof that the app exposes an API.
 */
export function shouldRunBackendQa({ previewConfig = {}, acceptancePlan = {}, signals = {}, profile = {} } = {}) {
  if (previewConfig.runBackendQa === false || acceptancePlan.skipBackendQa === true) return false;
  if (acceptancePlan.requireBackendQa === true) return true;
  const contractRequiresApi = acceptancePlan.blueprint?.backend?.required === true
    || acceptancePlan.blueprint?.api?.required === true;
  return Boolean(signals.hasApiRoutes && (signals.hasCrudRoutes || contractRequiresApi));
}
