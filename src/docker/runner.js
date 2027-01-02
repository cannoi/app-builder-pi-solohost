/**
 * BuildRunner — native preview only (no container engine).
 *
 * Persistent interactive previews use NativePreview. Ephemeral verification can use the dedicated remote worker when auto-provisioned by Compose.
 * Docker-only apps are reported honestly as `preview_limited` (preview has no Docker);
 * the final image is built by GitHub Actions / SoloHost on Publish.
 */

import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { NativePreview } from '../runtime/native-preview.js';
import { PREVIEW_NOTICE } from '../runtime/preview-messages.js';
import { RemoteSandboxWorker, shouldFallbackToLocalSandbox } from '../runtime/remote-sandbox-worker.js';

export class BuildRunner {
  constructor({ cfg, log, browserFactory = null } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.browserFactory = browserFactory;
    this.native = new NativePreview({ cfg, log, browserFactory });
    this.remoteWorker = new RemoteSandboxWorker({ log });
  }

  status() {
    return {
      engine: 'native-preview',
      mode: process.env.BUILDER_SANDBOX_MODE || 'auto',
      executionWorker: ['required', 'remote'].includes(String(process.env.BUILDER_SANDBOX_MODE || 'auto').toLowerCase()) && !this.remoteWorker.configured ? 'remote-worker-required-not-configured' : (this.remoteWorker.configured && !['local', 'off', 'disabled'].includes(String(process.env.BUILDER_SANDBOX_MODE || 'auto').toLowerCase()) ? 'remote-worker-preferred' : 'local-transactional-workspace'),
      fallbackPolicy: String(process.env.BUILDER_SANDBOX_MODE || 'auto').toLowerCase() === 'auto' ? 'visible-local-fallback-if-worker-unavailable' : 'strict',
      remoteWorkerConfigured: this.remoteWorker.configured,
      remoteWorkerAvailability: this.remoteWorker.configured ? 'configured-not-health-checked' : 'not-configured',
      usable: true,
      dockerSocket: false,
      socketPresent: false,
      container: false,
      zeroConfig: true,
      active: this.native.listActive(),
      notice: PREVIEW_NOTICE,
      message: PREVIEW_NOTICE.en,
    };
  }

  async run(spec = {}) {
    return this.runApp({
      sourcePath: spec.sourcePath,
      projectSlug: spec.projectSlug,
      timeout: spec.timeout || this.cfg?.limits?.sandboxTimeoutSec,
      keepRunning: false,
    });
  }

  async runApp({ sourcePath, projectSlug, timeout = 180, keepRunning = true, acceptancePlan = null, captureImages = false, skipInternetProbe = false, envOverrides = null, metadataDir = null, artifactsDir = null, projectRoot = null, skipVerification = false, signal = null } = {}) {
    const mode = String(process.env.BUILDER_SANDBOX_MODE || 'auto').toLowerCase();
    const useRemote = !keepRunning && !['local', 'off', 'disabled'].includes(mode) && this.remoteWorker.configured;
    if (!keepRunning && (mode === 'required' || mode === 'remote') && !this.remoteWorker.configured) {
      return { ok: false, status: 'failed', reasonCode: 'REMOTE_WORKER_REQUIRED_NOT_CONFIGURED', error: 'Sandbox mode requires a remote worker, but no worker URL is configured.' };
    }
    if (useRemote) {
      const remote = await this.remoteWorker.execute({ sourcePath, projectSlug, timeout, acceptancePlan, captureImages, skipInternetProbe, envOverrides, metadataDir, artifactsDir });
      if (remote?.ok || !shouldFallbackToLocalSandbox(mode, remote)) return remote;
      const warning = 'Remote worker is unavailable. Verification is falling back to the transactional local workspace; this does not provide container/OS isolation.';
      this.log?.warn?.('[sandbox] ' + warning, { projectSlug, reasonCode: remote.reasonCode });
      const local = await this.native.run({ sourcePath, projectSlug, timeout, keepRunning, acceptancePlan, captureImages, skipInternetProbe, envOverrides, metadataDir, artifactsDir, projectRoot, skipVerification, signal });
      return {
        ...local,
        workerFallback: true,
        executionWorker: 'local-transactional-workspace',
        sandboxLevel: 'filesystem-transactional-only',
        workerFailureReason: remote.reasonCode,
        warnings: [...(Array.isArray(local?.warnings) ? local.warnings : []), warning],
      };
    }
    return this.native.run({ sourcePath, projectSlug, timeout, keepRunning, acceptancePlan, captureImages, skipInternetProbe, envOverrides, metadataDir, artifactsDir, projectRoot, skipVerification, signal });
  }

  async stopApp({ projectSlug, instanceId = null } = {}) {
    return this.native.stop({ projectSlug, instanceId });
  }

  async stopAllPreviews() {
    return this.native.stopAll();
  }

  async appStatus({ projectSlug } = {}) {
    return this.native.status({ projectSlug });
  }

  previewUsesSource({ projectSlug, sourcePath } = {}) {
    return this.native.usesSource({ projectSlug, sourcePath });
  }

  getLiveLogs({ projectSlug } = {}) {
    return this.native.getLiveLogs({ projectSlug });
  }

  /** Images are built by GitHub Actions / SoloHost on Publish — never inside preview. */
  async buildImage() {
    return { status: 'skipped', engine: 'native-preview', reason: 'Docker images are built when you Publish (GitHub Actions / SoloHost). Preview does not use Docker.' };
  }

  async ensureBuildFiles(sourcePath, runtimeSpec = null) {
    const detectedFile = runtimeSpec?.kind === 'dockerfile' && runtimeSpec.file
      ? path.join(sourcePath, runtimeSpec.file)
      : path.join(sourcePath, 'Dockerfile');
    try {
      await fs.access(detectedFile);
      // A user/AI-written Alpine Dockerfile with a C++ addon (sqlite3, bcrypt, sharp…) but no compiler crashes the
      // published image with "Could not locate the bindings file". Add the build toolchain deterministically.
      let nativePatched = false;
      try {
        const pkgForNative = JSON.parse(await fs.readFile(path.join(sourcePath, 'package.json'), 'utf8'));
        const text = await fs.readFile(detectedFile, 'utf8');
        const patched = patchDockerfileForNativeAddons(text, pkgForNative);
        if (patched !== text) { await fs.writeFile(detectedFile, patched, 'utf8'); nativePatched = true; }
      } catch { /* no package.json or unreadable Dockerfile: leave untouched */ }
      return { ok: true, created: false, nativePatched, path: detectedFile, contextPath: path.dirname(detectedFile), dockerfile: path.basename(detectedFile) };
    } catch { /* create below */ }
    let packageJson = null;
    try { packageJson = JSON.parse(await fs.readFile(path.join(sourcePath, 'package.json'), 'utf8')); } catch { /* */ }
    const entries = await fs.readdir(sourcePath).catch(() => []);
    const buildable = Boolean(
      packageJson
      || entries.some((n) => ['index.html', 'requirements.txt', 'pyproject.toml', 'app.py', 'main.py', 'go.mod', 'main.go', 'index.php', 'composer.json', 'server.js', 'index.js', 'app.js'].includes(n))
    );
    if (!buildable) return { ok: false, created: false, error: 'Dockerfile is missing and no recognized app entry or package.json was found to create one.' };
    const dockerfile = path.join(sourcePath, 'Dockerfile');
    await fs.writeFile(dockerfile, dockerfileForProject({ packageJson, sourceDir: sourcePath, files: entries }), 'utf8');
    return { ok: true, created: true, path: dockerfile, contextPath: sourcePath, dockerfile: 'Dockerfile' };
  }

  async execSandbox() {
    return { status: 'blocked', runtime: 'native-preview', error: 'Raw shell commands are disabled. Use Build, Run, Check, or Improve.' };
  }

  // Container inspection APIs are not available in preview.
  async listContainers() { return { status: 'passed', engine: 'native-preview', items: [] }; }
  async inspectContainer() { return { status: 'blocked', engine: 'native-preview', error: 'Preview does not use containers.' }; }
  async logs() { return ''; }
  async imageInfo() { return { status: 'blocked', engine: 'native-preview', error: 'Preview does not use container images.' }; }
  async imageHistory() { return { status: 'blocked', engine: 'native-preview', items: [] }; }
  async exportImage() { return { status: 'blocked', error: 'Image export is not available in preview.' }; }
  async exportContainer() { return { status: 'blocked', error: 'Container import/export is not available in preview.' }; }
  async pushImage() { return { status: 'skipped', reason: 'Final GHCR publication is handled by GitHub Actions.' }; }
  async verifyImage() { return { ok: false, error: 'Preview does not build images.' }; }
}

const HEALTHCHECK_NODE = `HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=3 \\
  CMD node -e "const p=process.env.PORT||8080;Promise.any([fetch('http://127.0.0.1:'+p+'/health').then(r=>{if(!r.ok&&r.status>=500)throw 1}),fetch('http://127.0.0.1:'+p+'/').then(r=>{if(r.status>=500)throw 1})]).then(()=>process.exit(0)).catch(()=>process.exit(1))"`;

const LABEL_LINE = `LABEL org.opencontainers.image.source="https://github.com/cannoi/app-builder-pi-solohost"`;

const NATIVE_ADDON_PKGS = new Set(['better-sqlite3', 'sqlite3', 'bcrypt', 'sharp', 'canvas', 'argon2', 're2', 'node-pty']);

/** Inserts `apk add python3 make g++` after every Alpine Node FROM when a native addon is used and no toolchain exists. */
export function patchDockerfileForNativeAddons(text, packageJson) {
  const deps = { ...(packageJson?.dependencies || {}), ...(packageJson?.devDependencies || {}) };
  if (!Object.keys(deps).some((n) => NATIVE_ADDON_PKGS.has(n))) return text;
  if (/\bg\+\+|build-base/.test(text)) return text;
  if (!/^FROM\s+node:[^\s]*alpine/im.test(text)) return text;
  return text.replace(/^(FROM\s+node:[^\s]*alpine[^\n]*\n)/gim, '$1RUN apk add --no-cache python3 make g++\n');
}

function inlineStaticServerScript(preferredDirs) {
  const dirsLiteral = JSON.stringify(preferredDirs);
  return `const http=require('http'),fs=require('fs'),path=require('path');` +
    `const MIME={'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.mjs':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.ico':'image/x-icon','.woff2':'font/woff2','.woff':'font/woff'};` +
    `const rootDir=${dirsLiteral}.map(d=>path.resolve('/app',d)).find(d=>fs.existsSync(path.join(d,'index.html')))||path.resolve('/app');` +
    `const port=Number(process.env.PORT||8080);` +
    `http.createServer((req,res)=>{` +
    `const p=(req.url||'/').split('?')[0];` +
    `if(p==='/health'){res.writeHead(200,{'Content-Type':'application/json'});res.end('{"ok":true}');return;}` +
    `let rel=decodeURIComponent(p);if(rel.endsWith('/'))rel+='index.html';` +
    `let file=path.resolve(rootDir,'.'+rel);` +
    `if(!file.startsWith(rootDir+path.sep)&&file!==rootDir){res.writeHead(403);res.end('Forbidden');return;}` +
    `if(!fs.existsSync(file)||fs.statSync(file).isDirectory()){` +
    `if(!path.extname(rel)&&fs.existsSync(path.join(rootDir,'index.html'))){file=path.join(rootDir,'index.html');}` +
    `else{res.writeHead(404);res.end('Not found');return;}}` +
    `const ext=path.extname(file).toLowerCase();` +
    `res.writeHead(200,{'Content-Type':MIME[ext]||'application/octet-stream'});` +
    `fs.createReadStream(file).pipe(res);` +
    `}).listen(port,'0.0.0.0',()=>console.log('Listening on 0.0.0.0:'+port));`;
}

export function dockerfileForProject({ packageJson = null, sourceDir = null, files = [] } = {}) {
  let effectiveFiles = Array.isArray(files) ? [...files] : [];
  if (!effectiveFiles.length && sourceDir) {
    try {
      effectiveFiles = fssync.readdirSync(sourceDir);
    } catch { /* ignore */ }
  }
  let effectivePkg = packageJson;
  if (!effectivePkg && sourceDir) {
    try {
      effectivePkg = JSON.parse(fssync.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
    } catch { /* no package.json */ }
  }
  const fileSet = new Set(effectiveFiles.map((f) => String(f).replace(/\\/g, '/')));
  const has = (name) => fileSet.has(name);
  packageJson = effectivePkg;

  // Python app (no Node package.json)
  if (!packageJson && (has('requirements.txt') || has('pyproject.toml') || has('app.py') || has('main.py') || has('server.py') || has('manage.py'))) {
    const entry = ['app.py', 'main.py', 'server.py', 'manage.py'].find(has) || 'app.py';
    const cmd = entry === 'manage.py'
      ? `["sh","-lc","python manage.py runserver 0.0.0.0:\${PORT:-8080}"]`
      : `["python","${entry}"]`;
    return [
      'FROM python:3.12-slim',
      'WORKDIR /app',
      'COPY . .',
      has('requirements.txt') ? 'RUN pip install --no-cache-dir -r requirements.txt' : '',
      'ENV PORT=8080',
      'ENV HOST=0.0.0.0',
      'EXPOSE 8080',
      LABEL_LINE,
      'HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=3 \\',
      '  CMD python -c "import os,urllib.request;p=os.environ.get(\'PORT\',\'8080\');urllib.request.urlopen(\'http://127.0.0.1:\'+p+\'/\')" || exit 1',
      `CMD ${cmd}`,
      '',
    ].filter(Boolean).join('\n');
  }

  // Go app (no Node package.json)
  if (!packageJson && (has('go.mod') || has('main.go'))) {
    return [
      'FROM golang:1.23-alpine AS builder',
      'WORKDIR /src',
      'COPY . .',
      has('go.mod') ? 'RUN go mod download && CGO_ENABLED=0 go build -o /out/server .' : 'RUN CGO_ENABLED=0 go build -o /out/server main.go',
      '',
      'FROM alpine:3.20',
      'WORKDIR /app',
      'COPY --from=builder /out/server /app/server',
      'COPY . .',
      'ENV PORT=8080',
      'EXPOSE 8080',
      LABEL_LINE,
      'CMD ["/app/server"]',
      '',
    ].join('\n');
  }

  // PHP app (no Node package.json)
  if (!packageJson && (has('index.php') || has('public/index.php') || has('composer.json'))) {
    const docRoot = has('public/index.php') ? 'public' : '.';
    return [
      'FROM php:8.3-cli-alpine',
      'WORKDIR /app',
      'COPY . .',
      'ENV PORT=8080',
      'EXPOSE 8080',
      LABEL_LINE,
      `CMD ["sh","-lc","php -S 0.0.0.0:\${PORT:-8080} -t ${docRoot}"]`,
      '',
    ].join('\n');
  }

  // Static HTML app (no package.json)
  if (!packageJson && (has('index.html') || has('public/index.html') || has('dist/index.html') || has('build/index.html') || has('www/index.html'))) {
    const serverCode = Buffer.from(inlineStaticServerScript(['dist', 'build', 'public', 'www', '.']), 'utf8').toString('base64');
    return [
      'FROM node:24-alpine',
      'WORKDIR /app',
      'COPY . .',
      `RUN node -e "require('fs').writeFileSync('/app/_serve_static.cjs', Buffer.from('${serverCode}','base64'))"`,
      'ENV PORT=8080',
      'EXPOSE 8080',
      LABEL_LINE,
      HEALTHCHECK_NODE,
      'CMD ["node","/app/_serve_static.cjs"]',
      '',
    ].join('\n');
  }

  const pkg = packageJson || {};
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const depNames = Object.keys(deps);
  const needsNative = depNames.some((n) => NATIVE_ADDON_PKGS.has(n));
  const nativeApk = needsNative ? 'RUN apk add --no-cache python3 make g++\n' : '';
  const scripts = pkg.scripts || {};
  const start = String(scripts.start || '').trim();
  const build = String(scripts.build || '').trim();
  const hasServerEntry = ['server.js', 'index.js', 'app.js', 'src/server.js', 'src/index.js', 'server.mjs', 'index.mjs', 'backend/server.js'].some(has)
    || Boolean(pkg.main && !/vite/i.test(String(pkg.main)));
  const isBackendStart = Boolean(start && !/\bvite(?:\s+preview)?\b/i.test(start));
  const isSpaFrontend = Boolean((deps.vite || build.includes('vite') || build.includes('react-scripts') || build.includes('tsc')) && !isBackendStart && !(deps.express || deps.fastify || deps.koa || deps.hono));

  if (isSpaFrontend) {
    const serverCode = Buffer.from(inlineStaticServerScript(['dist', 'build', 'out', 'public', '.']), 'utf8').toString('base64');
    return [
      'FROM node:24-alpine AS builder',
      'WORKDIR /app',
      nativeApk.trim(),
      'COPY package*.json ./',
      'RUN if [ -f package-lock.json ]; then npm ci --include=dev || npm install --include=dev; else npm install --include=dev; fi',
      'COPY . .',
      build ? 'RUN npm run build' : '',
      '',
      'FROM node:24-alpine',
      'WORKDIR /app',
      'COPY --from=builder /app ./',
      `RUN node -e "require('fs').writeFileSync('/app/_serve_spa.cjs', Buffer.from('${serverCode}','base64'))"`,
      'ENV NODE_ENV=production',
      'ENV PORT=8080',
      'ENV BIND=0.0.0.0',
      'EXPOSE 8080',
      LABEL_LINE,
      HEALTHCHECK_NODE,
      'CMD ["node","/app/_serve_spa.cjs"]',
      '',
    ].filter(Boolean).join('\n');
  }

  // Inferred runtime start command
  const entryFile = (pkg.main && !/^\s*$/.test(String(pkg.main))) ? String(pkg.main)
    : (['server.js', 'dist/server.js', 'dist/index.js', 'src/server.js', 'index.js', 'app.js'].find(has) || 'src/server.js');
  const command = start === 'node src/server.js'
    ? ['node', 'src/server.js']
    : start
      ? ['sh', '-lc', start]
      : ['node', entryFile];

  if (build && (hasServerEntry || start)) {
    return [
      'FROM node:24-alpine',
      'WORKDIR /app',
      nativeApk.trim(),
      'COPY package*.json ./',
      'RUN if [ -f package-lock.json ]; then npm ci --include=dev || npm install --include=dev; else npm install --include=dev; fi',
      'COPY . .',
      'RUN npm run build && npm prune --omit=dev || true',
      'ENV NODE_ENV=production',
      'ENV PORT=8080',
      'ENV BIND=0.0.0.0',
      'EXPOSE 8080',
      LABEL_LINE,
      HEALTHCHECK_NODE,
      `CMD ${JSON.stringify(command)}`,
      '',
    ].filter(Boolean).join('\n');
  }

  return [
    'FROM node:24-alpine',
    'WORKDIR /app',
    nativeApk.trim(),
    'COPY package*.json ./',
    'RUN if [ -f package-lock.json ]; then npm ci --omit=dev || npm install --omit=dev; else npm install --omit=dev; fi',
    'COPY . .',
    'ENV NODE_ENV=production',
    'ENV PORT=8080',
    'ENV BIND=0.0.0.0',
    'EXPOSE 8080',
    LABEL_LINE,
    HEALTHCHECK_NODE,
    `CMD ${JSON.stringify(command)}`,
    '',
  ].filter(Boolean).join('\n');
}

