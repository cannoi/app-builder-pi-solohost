/**
 * Digest v2 builder for a project workspace (P4 & P10).
 * Uses full Project Index (zero 250-file cap, full sourceHash over all non-generated files).
 */
import { redactText } from './redact.js';
import { getProjectIndex, truncateList } from '../services/project-index.js';

export async function buildWorkspaceDigestFromDisk({ project, sourceDir, currentDigest = null, force = false } = {}) {
  if (!project || !sourceDir) return null;

  const index = await getProjectIndex(sourceDir, { force });
  const hash = index.sourceHash;

  if (!force && currentDigest && currentDigest.sourceHash === hash && currentDigest.version === 2) {
    return { ...currentDigest, stale: false };
  }

  const topFilesTrunc = truncateList(
    index.files.filter((f) => f.class !== 'generated').map((f) => f.path),
    30,
  );
  const largestTrunc = truncateList(index.largestFiles || [], 8);
  const dirsSummary = (index.topDirectories || [])
    .slice(0, 8)
    .map((d) => `${d.dir}(${d.files})`)
    .join(', ');

  const summaryParts = [
    `Project: ${project.name || project.slug} (${project.status || 'UNKNOWN'})`,
    `Files: ${index.fileCount} source entries (${index.totalLines} lines)`,
    index.stack?.frameworks?.length ? `Stack: ${index.stack.frameworks.join('+')}` : (index.stack?.runtime ? `Runtime: ${index.stack.runtime}` : null),
    index.served?.entryPoint ? `Entry: ${index.served.entryPoint}` : null,
    index.served?.servedAssets?.length ? `Served assets: ${index.served.servedAssets.length}` : null,
    index.theme?.strategy ? `Theme/CSS: ${index.theme.strategy}` : null,
    dirsSummary ? `Dirs: ${dirsSummary}` : null,
    index.packageJson?.scripts ? `Scripts: ${Object.keys(index.packageJson.scripts).join(', ')}` : null,
    topFilesTrunc.items.length
      ? `Top files: ${topFilesTrunc.items.slice(0, 15).join(', ')}${index.fileCount > 15 ? ` (showing 15 of ${index.fileCount})` : ''}`
      : null,
  ].filter(Boolean);

  return {
    version: 2,
    summary: redactText(summaryParts.join(' · ')),
    sourceHash: hash,
    fileCount: index.fileCount,
    totalBytes: index.totalBytes,
    totalLines: index.totalLines,
    stack: index.stack,
    entryPoint: index.served?.entryPoint || null,
    servedAssets: (index.served?.servedAssets || []).slice(0, 40),
    servedAssetsTruncated: (index.served?.servedAssets || []).length > 40,
    servedAssetsTotal: (index.served?.servedAssets || []).length,
    theme: index.theme,
    directories: (index.topDirectories || []).slice(0, 15),
    largestFiles: largestTrunc.items,
    largestFilesTruncated: largestTrunc.truncated,
    topFiles: topFilesTrunc.items,
    topFilesTruncated: topFilesTrunc.truncated,
    topFilesTotal: topFilesTrunc.total,
    scripts: index.packageJson?.scripts ? Object.keys(index.packageJson.scripts) : [],
    updatedAt: new Date().toISOString(),
    stale: false,
  };
}

export default { buildWorkspaceDigestFromDisk };
