import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VENDOR_FILES = ['solohost-ui.css', 'icons.js', 'charts.js'];

function defaultVendorAssetsDir(cfg = null) {
  if (cfg?.templatesDir) {
    return path.join(cfg.templatesDir, 'assets', 'vendor');
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../templates/assets/vendor');
}

/**
 * Copy lightweight SoloHost Local Vendor Kit (CSS + Lucide-compatible SVG icons + SVG charts)
 * into <sourceDir>/public/vendor/ in < 50ms with zero npm install or external CDN calls.
 */
export async function installVendorKit(sourceDir, cfg = null, { force = false } = {}) {
  if (!sourceDir) return { installed: false, files: [] };
  const srcVendorDir = defaultVendorAssetsDir(cfg);
  const destPublicDir = path.join(sourceDir, 'public');
  const destVendorDir = path.join(destPublicDir, 'vendor');

  const srcExists = await fs.stat(srcVendorDir).then((s) => s.isDirectory()).catch(() => false);
  if (!srcExists) return { installed: false, files: [] };

  await fs.mkdir(destVendorDir, { recursive: true });
  const copied = [];
  for (const name of VENDOR_FILES) {
    const srcFile = path.join(srcVendorDir, name);
    const destFile = path.join(destVendorDir, name);
    const exists = await fs.stat(destFile).then((s) => s.isFile()).catch(() => false);
    if (exists && !force) continue;
    const buf = await fs.readFile(srcFile).catch(() => null);
    if (!buf) continue;
    await fs.writeFile(destFile, buf);
    copied.push(`public/vendor/${name}`);
  }
  return { installed: true, files: copied };
}
