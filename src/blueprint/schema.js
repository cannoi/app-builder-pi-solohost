/**
 * Product Blueprint Schema (v1.0) — single source of functional truth
 * connecting AI Panel discovery, Design Director, Backend Architect, Template Kit, DARE, and QA.
 */
import { createHash } from 'node:crypto';
import { localeFromLanguage } from '../ai/language.js';

export const BLUEPRINT_VERSION = '1.0';

const VALID_FIELD_TYPES = new Set([
  'text',
  'number',
  'currency',
  'date',
  'datetime',
  'boolean',
  'enum',
  'email',
  'phone',
  'textarea',
  'reference',
  'json',
]);

const VALID_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

function cleanStr(val, max = 300) {
  return String(val ?? '').trim().slice(0, max);
}

function slugId(val, fallback = 'item') {
  const s = cleanStr(val, 80)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return s || fallback;
}

function normalizeRoles(rawRoles) {
  const src = Array.isArray(rawRoles) && rawRoles.length
    ? rawRoles
    : [
        { id: 'owner', name: 'Owner / Admin', permissions: ['*'] },
        { id: 'staff', name: 'Staff', permissions: ['read', 'create', 'update'] },
      ];
  return src.slice(0, 10).map((r, i) => {
    if (typeof r === 'string') {
      const id = slugId(r, `role_${i + 1}`);
      return { id, name: cleanStr(r, 80), permissions: id === 'owner' || id === 'admin' ? ['*'] : ['read', 'create', 'update'] };
    }
    const name = cleanStr(r?.name || r?.label || r?.id || `Role ${i + 1}`, 80);
    const id = slugId(r?.id || name, `role_${i + 1}`);
    const permissions = Array.isArray(r?.permissions) && r.permissions.length
      ? r.permissions.map((p) => cleanStr(p, 60)).filter(Boolean)
      : ['read', 'create', 'update'];
    return { id, name, permissions };
  });
}

function normalizeEntities(rawEntities) {
  if (!Array.isArray(rawEntities)) return [];
  return rawEntities.slice(0, 12).map((ent, idx) => {
    const name = slugId(ent?.name || ent?.id || `entity_${idx + 1}`, `entity_${idx + 1}`);
    const label = cleanStr(ent?.label || ent?.title || ent?.name || `Entity ${idx + 1}`, 80);
    const rawFields = Array.isArray(ent?.fields) && ent.fields.length
      ? ent.fields
      : [
          { name: 'title', label: 'Name', type: 'text', required: true },
          { name: 'status', label: 'Status', type: 'enum', options: ['active', 'pending', 'done'], required: false },
          { name: 'notes', label: 'Notes', type: 'textarea', required: false },
        ];
    const fields = rawFields.slice(0, 20).map((f, fi) => {
      const fName = slugId(f?.name || f?.id || `field_${fi + 1}`, `field_${fi + 1}`);
      const fType = VALID_FIELD_TYPES.has(String(f?.type || '').toLowerCase())
        ? String(f.type).toLowerCase()
        : 'text';
      return {
        name: fName,
        label: cleanStr(f?.label || f?.name || fName, 80),
        type: fType,
        required: Boolean(f?.required),
        ...(Array.isArray(f?.options) && f.options.length ? { options: f.options.map((o) => cleanStr(o, 60)).filter(Boolean) } : {}),
        ...(f?.ref ? { ref: slugId(f.ref) } : {}),
        ...(f?.default !== undefined ? { default: f.default } : {}),
      };
    });
    return {
      name,
      label,
      fields,
      constraints: Array.isArray(ent?.constraints) ? ent.constraints.map((c) => cleanStr(c, 160)).filter(Boolean) : [],
      relations: Array.isArray(ent?.relations) ? ent.relations.slice(0, 8) : [],
    };
  });
}

function normalizeScreens(rawScreens, entities = []) {
  if (Array.isArray(rawScreens) && rawScreens.length) {
    return rawScreens.slice(0, 12).map((s, idx) => ({
      id: slugId(s?.id || s?.name || `screen_${idx + 1}`, `screen_${idx + 1}`),
      title: cleanStr(s?.title || s?.name || `Screen ${idx + 1}`, 80),
      purpose: cleanStr(s?.purpose || s?.description || 'Manage records cleanly', 240),
      entity: s?.entity ? slugId(s.entity) : (entities[0]?.name || null),
      components: Array.isArray(s?.components) && s.components.length
        ? s.components.map((c) => cleanStr(c, 60)).filter(Boolean)
        : ['card', 'table', 'form', 'modal'],
    }));
  }
  const primaryEnt = entities[0]?.name || 'records';
  return [
    { id: 'dashboard', title: 'Dashboard', purpose: 'Overview metrics and recent activity', entity: primaryEnt, components: ['card', 'badge', 'skeleton'] },
    { id: 'list', title: 'Records', purpose: 'Search, filter, sort, and paginated table', entity: primaryEnt, components: ['input', 'select', 'table', 'empty-state', 'modal'] },
    { id: 'detail', title: 'Detail View', purpose: 'Inspect and update a single item', entity: primaryEnt, components: ['card', 'form', 'toast'] },
    { id: 'settings', title: 'Settings', purpose: 'Language switcher, theme presets, backup & restore', entity: null, components: ['select', 'btn', 'card'] },
  ];
}

function normalizeApi(rawApi, entities = []) {
  if (Array.isArray(rawApi) && rawApi.length) {
    return rawApi.slice(0, 32).map((ep) => {
      const method = VALID_METHODS.has(String(ep?.method || 'GET').toUpperCase())
        ? String(ep.method).toUpperCase()
        : 'GET';
      const pathStr = cleanStr(ep?.path || '/api/items', 160);
      return {
        method,
        path: pathStr.startsWith('/') ? pathStr : `/${pathStr}`,
        entity: ep?.entity ? slugId(ep.entity) : (entities[0]?.name || null),
        summary: cleanStr(ep?.summary || `${method} ${pathStr}`, 160),
        requestSchema: ep?.requestSchema && typeof ep.requestSchema === 'object' ? ep.requestSchema : null,
        responseSchema: ep?.responseSchema && typeof ep.responseSchema === 'object' ? ep.responseSchema : null,
        errorCodes: Array.isArray(ep?.errorCodes) && ep.errorCodes.length ? ep.errorCodes.map(Number).filter(Boolean) : [400, 404, 500],
      };
    });
  }
  const out = [
    { method: 'GET', path: '/health', entity: null, summary: 'Liveness probe', requestSchema: null, responseSchema: { ok: 'boolean' }, errorCodes: [500] },
    { method: 'GET', path: '/ready', entity: null, summary: 'Database readiness probe', requestSchema: null, responseSchema: { ok: 'boolean', db: 'string' }, errorCodes: [503] },
    { method: 'GET', path: '/api/backup', entity: null, summary: 'Export JSON backup', requestSchema: null, responseSchema: { version: 'string', data: 'object' }, errorCodes: [500] },
    { method: 'POST', path: '/api/restore', entity: null, summary: 'Restore JSON backup', requestSchema: { data: 'object' }, responseSchema: { ok: 'boolean' }, errorCodes: [400, 500] },
  ];
  for (const ent of entities) {
    const base = `/api/${ent.name}`;
    const required = (ent.fields || []).filter((f) => f.required).map((f) => f.name);
    out.push(
      { method: 'GET', path: base, entity: ent.name, summary: `List ${ent.label}`, requestSchema: null, responseSchema: { items: 'array', total: 'number' }, errorCodes: [500] },
      { method: 'POST', path: base, entity: ent.name, summary: `Create ${ent.label}`, requestSchema: { required }, responseSchema: { item: 'object' }, errorCodes: [400, 500] },
      { method: 'PUT', path: `${base}/:id`, entity: ent.name, summary: `Update ${ent.label}`, requestSchema: {}, responseSchema: { item: 'object' }, errorCodes: [400, 404, 500] },
      { method: 'DELETE', path: `${base}/:id`, entity: ent.name, summary: `Delete ${ent.label}`, requestSchema: null, responseSchema: { ok: 'boolean' }, errorCodes: [404, 500] },
    );
  }
  return out;
}

function normalizeAcceptance(rawAcc, entities = [], industry = 'general') {
  const list = Array.isArray(rawAcc) && rawAcc.length
    ? rawAcc
    : [
        { id: 'acc_ui_render', level: 'MUST', description: 'All primary screens render cleanly across desktop, tablet, and mobile viewports', verifiableBy: 'ui_render' },
        { id: 'acc_crud_persist', level: 'MUST', description: `Create and list ${entities[0]?.label || industry} records and keep data after server restart`, verifiableBy: 'persistence_restart' },
        { id: 'acc_validation', level: 'MUST', description: 'Invalid input returns HTTP 400 and shows inline error message in the UI', verifiableBy: 'api_crud' },
        { id: 'acc_theme_i18n', level: 'SHOULD', description: 'Users can switch theme presets and languages with one click', verifiableBy: 'ui_click' },
      ];
  return list.slice(0, 16).map((a, idx) => {
    if (typeof a === 'string') {
      return { id: `acc_${idx + 1}`, level: idx < 2 ? 'MUST' : 'SHOULD', description: cleanStr(a, 240), verifiableBy: 'ui_click' };
    }
    return {
      id: slugId(a?.id || `acc_${idx + 1}`, `acc_${idx + 1}`),
      level: String(a?.level || 'MUST').toUpperCase() === 'SHOULD' ? 'SHOULD' : 'MUST',
      description: cleanStr(a?.description || a?.text || a?.requirement || 'Verified passes', 240),
      verifiableBy: cleanStr(a?.verifiableBy || 'ui_render', 40),
    };
  });
}

/** Deterministic payload excluding volatile timestamps or the hash itself. */
export function canonicalBlueprintPayload(bp = {}) {
  return {
    version: String(bp.version || BLUEPRINT_VERSION),
    appName: cleanStr(bp.appName || '', 120),
    summary: cleanStr(bp.summary || '', 400),
    industry: slugId(bp.industry || 'general', 'general'),
    domainPackId: cleanStr(bp.domainPackId || '', 60),
    designPreset: cleanStr(bp.designPreset || 'solo-modern', 60),
    targetUsers: cleanStr(bp.targetUsers || 'Everyday non-technical users', 240),
    roles: bp.roles || [],
    features: bp.features || { core: [], optional: [] },
    journeys: bp.journeys || [],
    entities: bp.entities || [],
    screens: bp.screens || [],
    api: bp.api || [],
    businessRules: bp.businessRules || [],
    security: bp.security || {},
    acceptance: bp.acceptance || [],
    deployment: bp.deployment || {},
    languages: bp.languages || ['en'],
  };
}

export function computeBlueprintHash(bp = {}) {
  const payload = JSON.stringify(canonicalBlueprintPayload(bp));
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export function normalizeBlueprint(raw = {}) {
  const industry = slugId(raw.industry || 'general', 'general');
  const entities = normalizeEntities(raw.entities);
  const roles = normalizeRoles(raw.roles);
  const screens = normalizeScreens(raw.screens, entities);
  const api = normalizeApi(raw.api, entities);
  const acceptance = normalizeAcceptance(raw.acceptance, entities, industry);

  const rawLanguages = Array.isArray(raw.languages) && raw.languages.length
    ? raw.languages.map((l) => cleanStr(l, 20)).filter(Boolean)
    : ['en'];
  const languages = [...new Set(rawLanguages)].slice(0, 16);

  const featuresObj = raw.features && typeof raw.features === 'object'
    ? {
        core: (Array.isArray(raw.features.core) ? raw.features.core : []).map((f) => cleanStr(f, 160)).filter(Boolean).slice(0, 16),
        optional: (Array.isArray(raw.features.optional) ? raw.features.optional : []).map((f) => cleanStr(f, 160)).filter(Boolean).slice(0, 12),
      }
    : { core: ['Manage records with search & filter', 'Dashboard summary', 'Backup & restore JSON'], optional: ['CSV export'] };

  if (!featuresObj.core.length) {
    featuresObj.core.push('Manage primary records with SQLite persistence');
  }

  const security = {
    authRequired: Boolean(raw.security?.authRequired),
    rolesProtected: Boolean(raw.security?.rolesProtected),
    validation: raw.security?.validation !== false,
    passwordHash: raw.security?.authRequired ? 'node:crypto/scrypt' : 'none',
    sessionCookie: raw.security?.authRequired ? 'HttpOnly; SameSite=Lax' : 'none',
  };

  const deployment = {
    runtime: 'node-http-zero-build',
    database: 'node:sqlite',
    host: '0.0.0.0',
    port: Number(raw.deployment?.port) || 8080,
    dataVolume: '/data',
    backupRestore: raw.deployment?.backupRestore !== false,
    solohostPrimaryUi: true,
  };

  const normalized = {
    version: BLUEPRINT_VERSION,
    appName: cleanStr(raw.appName || raw.title || 'My App', 120),
    summary: cleanStr(raw.summary || raw.goal || 'Clean multi-screen web app with persistent storage.', 400),
    industry,
    domainPackId: cleanStr(raw.domainPackId || `domain-${industry}`, 60),
    designPreset: cleanStr(raw.designPreset || 'solo-modern', 60),
    targetUsers: cleanStr(raw.targetUsers || 'Everyday non-technical users', 240),
    roles,
    features: featuresObj,
    journeys: Array.isArray(raw.journeys) && raw.journeys.length
      ? raw.journeys.slice(0, 8)
      : [{ name: 'Primary flow', steps: ['Open dashboard', 'Search or create record', 'Verify data persists'] }],
    entities,
    screens,
    api,
    businessRules: Array.isArray(raw.businessRules) ? raw.businessRules.map((b) => cleanStr(b, 200)).filter(Boolean).slice(0, 12) : [],
    security,
    acceptance,
    deployment,
    languages,
    updatedAt: raw.updatedAt || new Date().toISOString(),
  };

  normalized.blueprintHash = computeBlueprintHash(normalized);
  return normalized;
}

export function validateBlueprint(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['Blueprint must be an object'], warnings: [], blueprint: null };
  }
  const errors = [];
  const warnings = [];
  if (!cleanStr(raw.industry, 60)) errors.push('industry is required');
  if (!Array.isArray(raw.roles) || raw.roles.length === 0) errors.push('roles[] must contain at least 1 role');
  if (!Array.isArray(raw.entities) || raw.entities.length === 0) errors.push('entities[] must contain at least 1 entity');
  if (!Array.isArray(raw.screens) || raw.screens.length < 2) errors.push('screens[] must contain at least 2 screens');
  if (!Array.isArray(raw.api) || raw.api.length < 2) errors.push('api[] must declare endpoints');
  if (!Array.isArray(raw.acceptance) || !raw.acceptance.some((a) => String(a?.level || '').toUpperCase() === 'MUST')) {
    errors.push('acceptance[] must include at least 1 MUST criterion');
  }
  if (raw.deployment?.dataVolume !== '/data') {
    errors.push('deployment.dataVolume must be "/data"');
  }
  if (!Array.isArray(raw.languages) || raw.languages.length === 0) {
    warnings.push('languages[] empty; defaulting to en');
  }
  const bp = normalizeBlueprint(raw);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    blueprint: bp,
  };
}

/**
 * Plain-language summary card for everyday non-technical users.
 */
export function summarizeBlueprintForUser(bp = {}, language = 'English') {
  const norm = bp?.blueprintHash ? bp : normalizeBlueprint(bp);
  const loc = localeFromLanguage(language || 'English');
  const vi = loc === 'vi';
  const roleNames = (norm.roles || []).map((r) => r.name).join(', ');
  const screenNames = (norm.screens || []).map((s) => s.title).join(', ');
  const entityNames = (norm.entities || []).map((e) => e.label).join(', ');
  const langs = (norm.languages || ['en']).join(', ');

  return {
    blueprintHash: norm.blueprintHash,
    appName: norm.appName,
    industry: norm.industry,
    designPreset: norm.designPreset,
    headline: vi ? `Bản thiết kế: ${norm.appName}` : `Blueprint: ${norm.appName}`,
    whatItDoes: norm.summary,
    whoUsesIt: norm.targetUsers,
    screensLabel: vi ? 'Các màn hình' : 'Screens',
    screensSummary: screenNames,
    dataLabel: vi ? 'Dữ liệu lưu bền vững' : 'Saved data',
    dataManaged: entityNames,
    rolesLabel: vi ? 'Vai trò người dùng' : 'Roles',
    rolesSummary: roleNames,
    languagesLabel: vi ? 'Ngôn ngữ hỗ trợ' : 'Languages',
    languagesSummary: langs,
    storageSummary: vi
      ? 'Lưu bền vững trên SQLite (/data), giữ nguyên khi khởi động lại và có nút sao lưu/khôi phục.'
      : 'Persistent SQLite storage (/data), survives restarts with one-click backup & restore.',
    approvalHint: vi
      ? 'Hãy kiểm tra thông tin trên rồi bấm Duyệt để bắt đầu tạo app.'
      : 'Review the plain-language summary above and click Approve to start building.',
  };
}

export default {
  BLUEPRINT_VERSION,
  canonicalBlueprintPayload,
  computeBlueprintHash,
  normalizeBlueprint,
  validateBlueprint,
  summarizeBlueprintForUser,
};
