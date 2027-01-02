/**
 * Architecture Protection Guard (v1.0.0).
 * Validates `architecture-manifest.json` integrity, Provider Hub seed catalog health,
 * 14-locale key parity, template catalog count, and essential deployment/test files.
 * Fails hard with actionable remediation when any P0 component or invariant breaks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function flattenKeys(obj, prefix = '', out = new Set()) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenKeys(v, key, out);
    else out.add(key);
  }
  return out;
}

export function checkArchitectureIntegrity(rootDir = process.cwd(), { manifestPath = null } = {}) {
  const root = path.resolve(rootDir);
  const mPath = manifestPath ? path.resolve(manifestPath) : path.join(root, 'architecture-manifest.json');
  const violations = [];
  const warnings = [];
  const stats = {
    manifestVersion: null,
    componentsChecked: 0,
    providers: 0,
    seedModels: 0,
    bestPicks: 0,
    endedProviders: 0,
    locales: 0,
    localeKeys: 0,
    templates: 0,
  };

  if (!fs.existsSync(mPath)) {
    violations.push({
      id: 'manifest-missing',
      tier: 'P0',
      file: 'architecture-manifest.json',
      reason: 'Architecture protection manifest is missing.',
      affects: 'All release and architecture integrity gates',
      dependents: ['scripts/release-pack.py', 'src/quality/architecture-guard.js'],
      recovery: 'Restore architecture-manifest.json at the repository root.',
    });
    return { ok: false, violations, warnings, stats };
  }

  let manifest;
  try {
    manifest = readJson(mPath);
  } catch (err) {
    violations.push({
      id: 'manifest-invalid-json',
      tier: 'P0',
      file: 'architecture-manifest.json',
      reason: `Failed to parse JSON: ${err.message}`,
      affects: 'All release and architecture integrity gates',
      dependents: ['scripts/release-pack.py'],
      recovery: 'Fix JSON syntax in architecture-manifest.json.',
    });
    return { ok: false, violations, warnings, stats };
  }

  stats.manifestVersion = manifest.manifestVersion || String(manifest.schemaVersion || 'unknown');
  const thresholds = manifest.thresholds || {};
  const components = Array.isArray(manifest.components) ? manifest.components : [];
  stats.componentsChecked = components.length;

  // 1) Protected paths existence
  for (const comp of components) {
    const tier = comp.tier || 'P0';
    for (const rel of (comp.paths || [])) {
      const full = path.join(root, rel);
      if (!fs.existsSync(full)) {
        const entry = {
          id: comp.id,
          tier,
          file: rel,
          reason: `Protected path is missing: ${rel}`,
          affects: comp.affects || 'Core functionality',
          dependents: comp.dependents || [],
          recovery: comp.recovery || 'Restore the missing file from source control or release archive.',
        };
        if (tier === 'P0') violations.push(entry);
        else warnings.push(entry);
      }
    }
  }

  // 2) Provider Hub seed catalog integrity
  const provSeedPath = path.join(root, 'src/ai/hub/data/providers-seed.json');
  const modelSeedPath = path.join(root, 'src/ai/hub/data/models-seed.json');
  const picksSeedPath = path.join(root, 'src/ai/hub/data/best-picks-seed.json');
  const seedComp = components.find((c) => c.id === 'provider-hub-seed-data') || {};

  if (fs.existsSync(provSeedPath)) {
    try {
      const doc = readJson(provSeedPath);
      const provList = Array.isArray(doc.providers) ? doc.providers : [];
      const endedList = Array.isArray(doc.endedProviders)
        ? doc.endedProviders
        : (Array.isArray(doc.ended) ? doc.ended : []);
      stats.providers = provList.length;
      stats.endedProviders = endedList.length;
      const minProv = Number(thresholds.minProviders ?? 80);
      if (stats.providers < minProv) {
        violations.push({
          id: 'provider-catalog-collapsed',
          tier: 'P0',
          file: 'src/ai/hub/data/providers-seed.json',
          reason: `Provider seed count ${stats.providers} is below minimum threshold ${minProv}.`,
          affects: seedComp.affects || 'Provider Hub catalog',
          dependents: seedComp.dependents || [],
          recovery: seedComp.recovery || 'Re-run scripts/import-awesome-free-ai-apis.mjs.',
        });
      }
      const minEnded = Number(thresholds.minEndedProviders ?? 10);
      if (stats.endedProviders < minEnded) {
        violations.push({
          id: 'ended-providers-collapsed',
          tier: 'P0',
          file: 'src/ai/hub/data/providers-seed.json',
          reason: `Ended provider count ${stats.endedProviders} is below minimum threshold ${minEnded}.`,
          affects: 'Excluding discontinued free providers from Auto Router',
          dependents: ['src/ai/hub/catalog.js'],
          recovery: seedComp.recovery || 'Re-run scripts/import-awesome-free-ai-apis.mjs.',
        });
      }
    } catch (err) {
      violations.push({
        id: 'provider-seed-corrupt',
        tier: 'P0',
        file: 'src/ai/hub/data/providers-seed.json',
        reason: `Corrupt providers-seed.json: ${err.message}`,
        affects: seedComp.affects || 'Provider Hub catalog',
        dependents: seedComp.dependents || [],
        recovery: seedComp.recovery || 'Re-run scripts/import-awesome-free-ai-apis.mjs.',
      });
    }
  }

  if (fs.existsSync(modelSeedPath)) {
    try {
      const doc = readJson(modelSeedPath);
      const list = Array.isArray(doc.models) ? doc.models : [];
      stats.seedModels = list.length;
      const minModels = Number(thresholds.minSeedModels ?? 200);
      if (stats.seedModels < minModels) {
        violations.push({
          id: 'seed-models-collapsed',
          tier: 'P0',
          file: 'src/ai/hub/data/models-seed.json',
          reason: `Seed models count ${stats.seedModels} is below minimum threshold ${minModels}.`,
          affects: 'Offline model catalog and metadata enrichment',
          dependents: ['src/ai/hub/catalog.js', 'src/ai/hub/registry.js'],
          recovery: seedComp.recovery || 'Re-run scripts/import-awesome-free-ai-apis.mjs.',
        });
      }
    } catch (err) {
      violations.push({
        id: 'model-seed-corrupt',
        tier: 'P0',
        file: 'src/ai/hub/data/models-seed.json',
        reason: `Corrupt models-seed.json: ${err.message}`,
        affects: 'Offline model catalog',
        dependents: ['src/ai/hub/catalog.js'],
        recovery: seedComp.recovery || 'Re-run scripts/import-awesome-free-ai-apis.mjs.',
      });
    }
  }

  if (fs.existsSync(picksSeedPath)) {
    try {
      const doc = readJson(picksSeedPath);
      const list = Array.isArray(doc.picks) ? doc.picks : [];
      stats.bestPicks = list.length;
      const minPicks = Number(thresholds.minBestPicks ?? 5);
      if (stats.bestPicks < minPicks) {
        violations.push({
          id: 'best-picks-collapsed',
          tier: 'P0',
          file: 'src/ai/hub/data/best-picks-seed.json',
          reason: `Best picks count ${stats.bestPicks} is below minimum threshold ${minPicks}.`,
          affects: 'Provider Hub best picks recommendations',
          dependents: ['src/ai/hub/catalog.js'],
          recovery: seedComp.recovery || 'Re-run scripts/import-awesome-free-ai-apis.mjs.',
        });
      }
    } catch (err) {
      violations.push({
        id: 'best-picks-corrupt',
        tier: 'P0',
        file: 'src/ai/hub/data/best-picks-seed.json',
        reason: `Corrupt best-picks-seed.json: ${err.message}`,
        affects: 'Provider Hub best picks',
        dependents: ['src/ai/hub/catalog.js'],
        recovery: seedComp.recovery || 'Re-run scripts/import-awesome-free-ai-apis.mjs.',
      });
    }
  }

  // 3) 14-locale presence and 100% key parity vs en.json
  const localesDir = path.join(root, 'public/locales');
  if (fs.existsSync(localesDir)) {
    const localeFiles = fs.readdirSync(localesDir).filter((f) => f.endsWith('.json')).sort();
    stats.locales = localeFiles.length;
    const expectedLocales = Number(thresholds.localeCount ?? 14);
    if (localeFiles.length < expectedLocales) {
      violations.push({
        id: 'locales-missing',
        tier: 'P0',
        file: 'public/locales/',
        reason: `Expected ${expectedLocales} locale files, found ${localeFiles.length}.`,
        affects: 'Multilingual UI support',
        dependents: ['public/app.js', 'src/server.js'],
        recovery: 'Restore missing locale JSON files in public/locales/.',
      });
    }
    const enPath = path.join(localesDir, 'en.json');
    if (fs.existsSync(enPath)) {
      const enKeys = flattenKeys(readJson(enPath));
      stats.localeKeys = enKeys.size;
      for (const f of localeFiles) {
        if (f === 'en.json') continue;
        try {
          const keys = flattenKeys(readJson(path.join(localesDir, f)));
          const missing = [...enKeys].filter((k) => !keys.has(k));
          const pluralForms = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
          const extra = [...keys].filter((k) => {
            if (enKeys.has(k)) return false;
            const dot = k.lastIndexOf('.');
            if (dot > 0) {
              const parent = k.slice(0, dot);
              const leaf = k.slice(dot + 1);
              if (pluralForms.has(leaf) && [...enKeys].some((ek) => ek.startsWith(`${parent}.`) && pluralForms.has(ek.slice(parent.length + 1)))) {
                return false;
              }
            }
            return true;
          });
          if (missing.length > 0 || extra.length > 0) {
            violations.push({
              id: 'locale-key-drift',
              tier: 'P0',
              file: `public/locales/${f}`,
              reason: `Locale key mismatch vs en.json (missing=${missing.length}: ${missing.slice(0, 5).join(', ')}; extra=${extra.length}: ${extra.slice(0, 5).join(', ')}).`,
              affects: `Multilingual UI (${f})`,
              dependents: ['public/app.js'],
              recovery: `Synchronize keys in public/locales/${f} with public/locales/en.json.`,
            });
          }
        } catch (err) {
          violations.push({
            id: 'locale-corrupt',
            tier: 'P0',
            file: `public/locales/${f}`,
            reason: `Failed to parse locale JSON: ${err.message}`,
            affects: `Multilingual UI (${f})`,
            dependents: ['public/app.js'],
            recovery: `Fix JSON syntax in public/locales/${f}.`,
          });
        }
      }
    }
  }

  // 4) Template catalog count
  const tplPath = path.join(root, 'templates/catalog/catalog.json');
  if (fs.existsSync(tplPath)) {
    try {
      const tplDoc = readJson(tplPath);
      const list = Array.isArray(tplDoc.templates) ? tplDoc.templates : (Array.isArray(tplDoc) ? tplDoc : []);
      stats.templates = list.length;
      const minTpl = Number(thresholds.minTemplates ?? 100);
      if (stats.templates < minTpl) {
        violations.push({
          id: 'template-catalog-collapsed',
          tier: 'P0',
          file: 'templates/catalog/catalog.json',
          reason: `Template catalog count ${stats.templates} is below minimum threshold ${minTpl}.`,
          affects: 'Offline template discovery and fast app scaffolding',
          dependents: ['src/templates'],
          recovery: 'Restore templates/catalog/catalog.json.',
        });
      }
    } catch (err) {
      violations.push({
        id: 'template-catalog-corrupt',
        tier: 'P0',
        file: 'templates/catalog/catalog.json',
        reason: `Corrupt template catalog: ${err.message}`,
        affects: 'Template catalog',
        dependents: ['src/templates'],
        recovery: 'Restore valid templates/catalog/catalog.json.',
      });
    }
  }

  // 5) Root .gitignore must not unanchor `data/` (which hides src/ai/hub/data/)
  const gitignorePath = path.join(root, '.gitignore');
  if (fs.existsSync(gitignorePath)) {
    const lines = fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/).map((l) => l.trim());
    if (lines.includes('data/') || lines.includes('data')) {
      violations.push({
        id: 'gitignore-unanchored-data',
        tier: 'P0',
        file: '.gitignore',
        reason: 'Unanchored `data/` rule in .gitignore silently excludes src/ai/hub/data/ seed JSON files.',
        affects: 'Provider Hub seed data tracking and release packaging',
        dependents: ['src/ai/hub/data/'],
        recovery: 'Anchor the rule to `/data/` in .gitignore.',
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    warnings,
    stats,
  };
}

export function formatArchitectureReport(result) {
  const lines = [];
  const s = result.stats || {};
  if (result.ok) {
    lines.push(
      `ARCH_GUARD PASS manifest=${s.manifestVersion} components=${s.componentsChecked} providers=${s.providers} seedModels=${s.seedModels} bestPicks=${s.bestPicks} ended=${s.endedProviders} locales=${s.locales} (${s.localeKeys} keys) templates=${s.templates} warnings=${result.warnings.length}`,
    );
  } else {
    lines.push(`ARCH_GUARD FAIL violations=${result.violations.length} warnings=${result.warnings.length}`);
  }
  for (const v of result.violations) {
    lines.push(`  [${v.tier}] ${v.id} (${v.file}): ${v.reason}`);
    if (v.affects) lines.push(`    affects: ${v.affects}`);
    if (v.dependents?.length) lines.push(`    dependents: ${v.dependents.join(', ')}`);
    if (v.recovery) lines.push(`    recovery: ${v.recovery}`);
  }
  for (const w of result.warnings) {
    lines.push(`  [WARN:${w.tier}] ${w.id} (${w.file}): ${w.reason}`);
  }
  return lines.join('\n');
}

// Direct CLI execution: node src/quality/architecture-guard.js [--strict] [--json] [rootDir]
const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const strict = args.includes('--strict');
  const rootArg = args.find((a) => !a.startsWith('--')) || process.cwd();
  const res = checkArchitectureIntegrity(rootArg);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatArchitectureReport(res)}\n`);
  }
  if (!res.ok || (strict && res.warnings.length > 0)) {
    process.exitCode = 1;
  }
}
