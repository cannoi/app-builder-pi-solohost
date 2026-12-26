/**
 * Backend Architecture Intelligence (`src/backend-arch/architect.js`):
 * - Selects pragmatic architecture tier from Product Blueprint (`small` vs `medium`)
 * - Generates SQLite DDL & idempotent migrations
 * - Validates API request payloads against Blueprint entity fields -> { error: { code, message, fields } }
 * - Materializes a runnable zero-build app into targetDir using Design Tokens + Core Scaffold
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeBlueprint } from '../blueprint/schema.js';
import { saveBlueprintToDir } from '../blueprint/generate.js';
import { generateTokensCss, generateComponentsCss } from '../design/tokens.js';
import { generateResponsiveLayoutCss, chooseNavigationLayout } from '../design/layouts.js';

const CORE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../templates/_core');

export function selectBackendArchitecture(rawBlueprint = {}) {
  const bp = rawBlueprint?.blueprintHash ? rawBlueprint : normalizeBlueprint(rawBlueprint);
  const entityCount = (bp.entities || []).length;
  const authRequired = Boolean(bp.security?.authRequired || bp.security?.rolesProtected);
  const tier = (authRequired || entityCount > 3) ? 'medium' : 'small';

  return {
    tier,
    runtime: 'node-http-esm',
    database: 'node:sqlite',
    storagePath: `${bp.deployment?.dataVolume || '/data'}/app.db`,
    layers: tier === 'medium'
      ? ['routes', 'auth-scrypt-cookie', 'rbac', 'service', 'sqlite-repository', 'migrations']
      : ['routes', 'service', 'sqlite-repository', 'migrations'],
    auth: {
      enabled: authRequired,
      algorithm: authRequired ? 'node:crypto/scrypt' : 'none',
      sessionCookie: authRequired ? 'HttpOnly; SameSite=Lax' : 'none',
      roles: (bp.roles || []).map((r) => r.id),
    },
    apiCount: (bp.api || []).length,
    entityCount,
  };
}

function sqlTypeForField(type = 'text') {
  switch (String(type || 'text').toLowerCase()) {
    case 'number':
    case 'currency':
      return 'REAL';
    case 'boolean':
      return 'INTEGER';
    default:
      return 'TEXT';
  }
}

export function generateSqlSchemaFromBlueprint(rawBlueprint = {}) {
  const bp = rawBlueprint?.blueprintHash ? rawBlueprint : normalizeBlueprint(rawBlueprint);
  const statements = [
    `CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TEXT NOT NULL);`,
    `CREATE TABLE IF NOT EXISTS app_records (id TEXT PRIMARY KEY, entity TEXT NOT NULL, data_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', title TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`,
    `CREATE INDEX IF NOT EXISTS idx_app_records_entity ON app_records(entity, updated_at DESC);`,
  ];
  if (bp.security?.authRequired) {
    statements.push(
      `CREATE TABLE IF NOT EXISTS app_users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL);`,
    );
  }
  for (const ent of bp.entities || []) {
    const safeName = `entity_${String(ent.name).replace(/[^a-z0-9_]/gi, '_')}`;
    const cols = [
      'id TEXT PRIMARY KEY',
      ...(ent.fields || []).map((f) => `${String(f.name).replace(/[^a-z0-9_]/gi, '_')} ${sqlTypeForField(f.type)}`),
      'created_at TEXT NOT NULL',
      'updated_at TEXT NOT NULL',
    ];
    statements.push(`CREATE TABLE IF NOT EXISTS ${safeName} (${cols.join(', ')});`);
  }
  return {
    version: '1',
    statements,
    sql: statements.join('\n'),
  };
}

export function validateAgainstBlueprintEntity(entity = {}, payload = {}, { partial = false } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      error: { code: 'INVALID_BODY', message: 'Request body must be a JSON object.', fields: { _body: 'Expected object' } },
    };
  }
  const fieldsErr = {};
  const fields = Array.isArray(entity?.fields) ? entity.fields : [];

  for (const f of fields) {
    const val = payload[f.name];
    const isEmpty = val === undefined || val === null || String(val).trim() === '';
    if (f.required && !partial && isEmpty) {
      fieldsErr[f.name] = `${f.label || f.name} is required`;
      continue;
    }
    if (isEmpty) continue;
    if ((f.type === 'number' || f.type === 'currency') && !Number.isFinite(Number(val))) {
      fieldsErr[f.name] = `${f.label || f.name} must be a valid number`;
    } else if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val).trim())) {
      fieldsErr[f.name] = `${f.label || f.name} must be a valid email`;
    } else if (f.type === 'enum' && Array.isArray(f.options) && f.options.length && !f.options.includes(String(val))) {
      fieldsErr[f.name] = `${f.label || f.name} must be one of: ${f.options.join(', ')}`;
    }
  }

  if (Object.keys(fieldsErr).length > 0) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: Object.values(fieldsErr)[0],
        fields: fieldsErr,
      },
    };
  }
  return { ok: true, error: null };
}

async function copyRecursive(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  for (const entry of await fs.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) await copyRecursive(from, to);
    else await fs.copyFile(from, to);
  }
}

export async function scaffoldCoreAppFromBlueprint({ blueprint, targetDir, appSlug = 'solohost-app' } = {}) {
  const bp = blueprint?.blueprintHash ? blueprint : normalizeBlueprint(blueprint);
  await copyRecursive(CORE_DIR, targetDir);

  // Write metadata/blueprint.json + tailored design tokens/layout
  const layout = chooseNavigationLayout({ industry: bp.industry, designPreset: bp.designPreset, screenCount: bp.screens?.length });
  await saveBlueprintToDir(targetDir, bp);
  await fs.writeFile(path.join(targetDir, 'public', 'tokens.css'), generateTokensCss(bp.designPreset || 'solo-modern'), 'utf8');
  await fs.writeFile(path.join(targetDir, 'public', 'components.css'), generateComponentsCss(), 'utf8');
  await fs.writeFile(path.join(targetDir, 'public', 'layout.css'), generateResponsiveLayoutCss(), 'utf8');

  const indexPath = path.join(targetDir, 'public', 'index.html');
  try {
    const html = await fs.readFile(indexPath, 'utf8');
    const updated = html.replace(/class="app-shell\s+layout-[a-z0-9_-]+"/i, `class="app-shell layout-${layout}"`);
    if (updated !== html) await fs.writeFile(indexPath, updated, 'utf8');
  } catch { /* keep default */ }

  const pkgPath = path.join(targetDir, 'package.json');
  try {
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
    pkg.name = appSlug.replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'solohost-app';
    await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  } catch { /* keep default */ }
  return {
    ok: true,
    targetDir,
    architecture: selectBackendArchitecture(bp),
    layout,
    blueprintHash: bp.blueprintHash,
  };
}

export default {
  selectBackendArchitecture,
  generateSqlSchemaFromBlueprint,
  validateAgainstBlueprintEntity,
  scaffoldCoreAppFromBlueprint,
};
