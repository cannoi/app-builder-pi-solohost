/**
 * Unified Browser QA Capability — Secret-Guarded Screenshot Capture.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { looksLikeSecret } from '../../../utils/mask.js';

export async function safeCaptureScreenshot(page, {
  targetPath = null,
  wantDataUrl = false,
  fullPage = true,
  maxBytes = 450 * 1024,
} = {}) {
  if (typeof page?.screenshot !== 'function') return { path: null, dataUrl: null };
  try {
    // Guard against capturing a screenshot containing visible raw API secrets in DOM text
    const visibleText = typeof page.evaluate === 'function'
      ? await page.evaluate(() => (document.body?.innerText || '').slice(0, 8000)).catch(() => '')
      : '';
    if (visibleText && looksLikeSecret(visibleText)) {
      return { path: null, dataUrl: null, omittedReason: 'secret_detected_in_dom' };
    }

    if (targetPath) {
      await fs.mkdir(path.dirname(targetPath), { recursive: true }).catch(() => {});
      const buf = await page.screenshot({ path: targetPath, fullPage }).catch(() => null);
      let dataUrl = null;
      if (wantDataUrl) {
        if (Buffer.isBuffer(buf) && buf.length > 0 && buf.length <= maxBytes) {
          dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
        } else if (!Buffer.isBuffer(buf)) {
          const disk = await fs.readFile(targetPath).catch(() => null);
          if (disk && disk.length > 0 && disk.length <= maxBytes) {
            dataUrl = `data:image/png;base64,${disk.toString('base64')}`;
          }
        }
      }
      return { path: targetPath, dataUrl };
    }

    if (wantDataUrl) {
      const buf = await page.screenshot({ fullPage }).catch(() => null);
      if (Buffer.isBuffer(buf) && buf.length > 0 && buf.length <= maxBytes) {
        return { path: null, dataUrl: `data:image/png;base64,${buf.toString('base64')}` };
      }
    }
  } catch {}
  return { path: null, dataUrl: null };
}

export default { safeCaptureScreenshot };
