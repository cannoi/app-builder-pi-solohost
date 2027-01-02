#!/usr/bin/env python3
"""
Root-anchored release packager & hard release gate for App Builder for Pi SoloHost.

Guarantees:
1. Only ROOT-level runtime/secret directories are excluded (projects/, data/, node_modules/, etc.).
   src/projects/, src/ai/providers/, src/i18n/, and solohost/ are NEVER excluded.
2. Release gate on the staged ZIP before publishing:
   - Unzips into a fresh empty temp directory
   - Verifies protected directories & every file in src/projects/ exist inside the ZIP
   - Scans every relative static/dynamic ES import across src/**/*.js and verifies target exists
   - Runs `npm ci` in the extracted temp directory
   - Boots `node src/server.js` on an isolated free port + temp DATA_DIR / PROJECTS_DIR / WORKSPACE_DIR
   - Checks `GET /health` returns HTTP 200 with {"status":"ok", "version": "<pkg_version>"}
   If ANY gate fails, removes the staged ZIP and exits non-zero.
"""
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from datetime import datetime, timezone

ROOT_EXCLUDE_DIRS = {
    'node_modules',
    '.git',
    'data',
    'projects',
    'workspace',
    'dist',
    'build',
    '.next',
    'tmp',
    '.cache',
    '.sandbox-auth',
    '.aistudio',
    '__pycache__',
    'templates/cache',
    'public/downloads',
    'public/assets/aistudio',
}

PROTECTED_PREFIXES = (
    'src/projects/',
    'src/ai/providers/',
    'src/ai/hub/data/',
    'src/ai/hub/routing/',
    'src/i18n/',
    'public/locales/',
    'templates/catalog/',
    'solohost/',
)

IMPORT_RE = re.compile(
    r"""(?m)^\s*(?:import|export)\s+(?:[^'"\n;]*?\s+from\s+)?['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)"""
)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fp:
        for chunk in iter(lambda: fp.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def is_excluded_dir(rel_posix):
    if rel_posix in ROOT_EXCLUDE_DIRS:
        return True
    parts = rel_posix.split('/')
    if parts[-1] == '__pycache__':
        return True
    return False


def is_excluded_file(rel_posix):
    base = os.path.basename(rel_posix).lower()
    if base.startswith('.env') and base != '.env.example':
        return True
    if base.endswith(('.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3')):
        return True
    if rel_posix.startswith('public/downloads/'):
        return True
    if rel_posix.endswith('.zip'):
        return True
    return False


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def verify_relative_imports(extracted_root):
    missing = []
    scanned = 0
    for dirpath, dirnames, filenames in os.walk(os.path.join(extracted_root, 'src')):
        dirnames[:] = [d for d in dirnames if d not in ('node_modules', '.git')]
        for f in filenames:
            if not f.endswith(('.js', '.mjs', '.cjs')):
                continue
            full = os.path.join(dirpath, f)
            scanned += 1
            with open(full, 'r', encoding='utf-8', errors='ignore') as fp:
                src = fp.read()
            # Strip block comments & single-line comments lightly to avoid false positives in docs
            src_nc = re.sub(r'/\*[\s\S]*?\*/', '', src)
            src_nc = re.sub(r'(?m)^\s*//.*$', '', src_nc)
            for m in IMPORT_RE.finditer(src_nc):
                spec = m.group(1) or m.group(2)
                if not spec or not spec.startswith('.'):
                    continue
                target = os.path.normpath(os.path.join(dirpath, spec))
                if os.path.isfile(target):
                    continue
                if os.path.isdir(target) and os.path.isfile(os.path.join(target, 'index.js')):
                    continue
                if any(os.path.isfile(target + ext) for ext in ('.js', '.mjs', '.cjs', '.json')):
                    continue
                # Ignore regex/template fragments
                if '${' in spec or ')' in spec or ' ' in spec:
                    continue
                rel_src = os.path.relpath(full, extracted_root).replace(os.sep, '/')
                missing.append((rel_src, spec))
    return scanned, missing


def run_release(root, out_name=None, skip_npm_ci=False):
    with open(os.path.join(root, 'package.json'), 'r', encoding='utf-8') as fp:
        pkg = json.load(fp)
    version = pkg['version']
    if not out_name:
        out_name = f"app-builder-pi-solohost-v{version.replace('.', '_')}.zip"

    downloads_dir = os.path.join(root, 'public', 'downloads')
    os.makedirs(downloads_dir, exist_ok=True)
    final_zip = os.path.join(downloads_dir, out_name)
    staged_zip = final_zip + '.staging'

    # Collect files with root-anchored exclusions
    files_to_pack = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root)
        rel_dir_posix = '' if rel_dir == '.' else rel_dir.replace(os.sep, '/')
        kept = []
        for d in sorted(dirnames):
            child_posix = f'{rel_dir_posix}/{d}' if rel_dir_posix else d
            if is_excluded_dir(child_posix):
                continue
            kept.append(d)
        dirnames[:] = kept
        for f in sorted(filenames):
            rel_posix = f'{rel_dir_posix}/{f}' if rel_dir_posix else f
            if is_excluded_file(rel_posix):
                continue
            if rel_posix in ('UPGRADE_MANIFEST.sha256', 'RELEASE_MANIFEST.json'):
                continue
            full_path = os.path.join(dirpath, f)
            if os.path.islink(full_path):
                continue
            files_to_pack.append((full_path, rel_posix))

    # Build fresh manifest lines
    manifest_lines = []
    for full_path, rel_posix in sorted(files_to_pack, key=lambda x: x[1]):
        manifest_lines.append(f'{sha256_file(full_path)}  {rel_posix}')
    manifest_text = '\n'.join(manifest_lines) + '\n'
    release_manifest = {
        'name': pkg.get('name', 'app-builder-pi-solohost'),
        'version': version,
        'edition': f'v{version}-everyday-users',
        'generatedAt': datetime.now(timezone.utc).isoformat(),
        'fileCount': len(files_to_pack) + 2,
        'protectedDirsVerified': list(PROTECTED_PREFIXES),
    }
    release_manifest_text = json.dumps(release_manifest, indent=2) + '\n'

    # Write staged zip
    if os.path.exists(staged_zip):
        os.remove(staged_zip)
    with zipfile.ZipFile(staged_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for full_path, rel_posix in sorted(files_to_pack, key=lambda x: x[1]):
            zf.write(full_path, rel_posix)
        zf.writestr('UPGRADE_MANIFEST.sha256', manifest_text)
        zf.writestr('RELEASE_MANIFEST.json', release_manifest_text)

    # === HARD RELEASE GATE ===
    tmp_dir = tempfile.mkdtemp(prefix='paf-release-gate-')
    proc = None
    try:
        with zipfile.ZipFile(staged_zip, 'r') as zf:
            bad = zf.testzip()
            if bad is not None:
                raise RuntimeError(f'Corrupt zip entry: {bad}')
            names = set(zf.namelist())
            # 1) Check protected dirs & exact disk parity for src/projects/
            for pref in PROTECTED_PREFIXES:
                if not any(n.startswith(pref) for n in names):
                    raise RuntimeError(f'Protected directory missing from ZIP: {pref}')
            disk_src_projects = sorted(
                f'src/projects/{f}'
                for f in os.listdir(os.path.join(root, 'src', 'projects'))
                if os.path.isfile(os.path.join(root, 'src', 'projects', f))
            )
            missing_sp = [f for f in disk_src_projects if f not in names]
            if missing_sp:
                raise RuntimeError(f'Missing src/projects files in ZIP: {missing_sp}')
            # Check no runtime/secret leaks
            leaks = [n for n in names if (
                n.startswith(('node_modules/', '.git/', 'data/', 'projects/', 'workspace/', 'templates/cache/', 'public/downloads/', 'public/assets/aistudio/'))
                or (os.path.basename(n).startswith('.env') and os.path.basename(n) != '.env.example')
                or n.endswith(('.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3'))
            )]
            if leaks:
                raise RuntimeError(f'Excluded files leaked into ZIP: {leaks[:10]}')
            zf.extractall(tmp_dir)

        # 2) Relative import scan across extracted src/
        scanned, missing_imports = verify_relative_imports(tmp_dir)
        print(f'GATE_IMPORTS scanned={scanned} missing={len(missing_imports)}')
        if missing_imports:
            raise RuntimeError(f'Missing relative imports: {missing_imports[:10]}')

        # 2b) Architecture Protection Guard (manifest, provider catalog seed, locales, templates, critical modules)
        guard_script = os.path.join(tmp_dir, 'src', 'quality', 'architecture-guard.js')
        manifest_file = os.path.join(tmp_dir, 'architecture-manifest.json')
        if not os.path.isfile(manifest_file):
            raise RuntimeError('Missing architecture-manifest.json inside staged ZIP')
        if not os.path.isfile(guard_script):
            raise RuntimeError('Missing src/quality/architecture-guard.js inside staged ZIP')
        gr = subprocess.run(['node', guard_script, '--strict'], cwd=tmp_dir, capture_output=True, text=True, timeout=60)
        if gr.returncode != 0:
            raise RuntimeError(f'GATE_ARCHITECTURE failed:\n{gr.stderr.strip() or gr.stdout.strip()}')
        print(f'GATE_ARCHITECTURE ok {(gr.stdout or "").strip().splitlines()[-1] if (gr.stdout or "").strip() else ""}')

        # 3) npm ci (real clean install)
        if not skip_npm_ci:
            print('GATE_NPM_CI starting...')
            r = subprocess.run(['npm', 'ci', '--no-audit', '--no-fund'], cwd=tmp_dir, capture_output=True, text=True, timeout=180)
            if r.returncode != 0:
                raise RuntimeError(f'npm ci failed (code {r.returncode}): {r.stderr[-600:] or r.stdout[-600:]}')
            print('GATE_NPM_CI ok')
        else:
            os.symlink(os.path.join(root, 'node_modules'), os.path.join(tmp_dir, 'node_modules'))
            print('GATE_NPM_CI skipped (symlinked)')

        # 4) Start server in isolated temp dirs & hit /health
        port = free_port()
        env = os.environ.copy()
        env.update({
            'PORT': str(port),
            'FACTORY_BIND': '127.0.0.1',
            'DATA_DIR': os.path.join(tmp_dir, '_gate_data'),
            'WORKSPACE_DIR': os.path.join(tmp_dir, '_gate_workspace'),
            'PROJECTS_DIR': os.path.join(tmp_dir, '_gate_projects'),
            'SHFH_ENABLED': '0',
        })
        proc = subprocess.Popen(['node', 'src/server.js'], cwd=tmp_dir, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        health_ok = False
        health_body = ''
        deadline = time.time() + 25.0
        while time.time() < deadline:
            if proc.poll() is not None:
                out, err = proc.communicate()
                raise RuntimeError(f'Server exited early ({proc.returncode}): {err[-600:] or out[-600:]}')
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=2.0) as resp:
                    if resp.status == 200:
                        health_body = resp.read().decode('utf-8', errors='replace')
                        data = json.loads(health_body)
                        if data.get('status') == 'ok' and data.get('version') == version:
                            health_ok = True
                            break
            except Exception:
                time.sleep(0.4)
        if not health_ok:
            raise RuntimeError(f'/health check failed. Last body: {health_body}')
        print(f'GATE_HEALTH ok body={health_body}')

        # Write fresh manifests back to workspace root too
        with open(os.path.join(root, 'UPGRADE_MANIFEST.sha256'), 'w', encoding='utf-8') as fp:
            fp.write(manifest_text)
        with open(os.path.join(root, 'RELEASE_MANIFEST.json'), 'w', encoding='utf-8') as fp:
            fp.write(release_manifest_text)

        os.replace(staged_zip, final_zip)
        size = os.path.getsize(final_zip)
        zip_sha = sha256_file(final_zip)
        print(f'RELEASE_OK file={final_zip}')
        print(f'FILES={len(files_to_pack) + 2} SRC_PROJECTS={len(disk_src_projects)} BYTES={size} SHA256={zip_sha}')
        return 0
    except Exception as exc:
        if os.path.exists(staged_zip):
            os.remove(staged_zip)
        print(f'RELEASE_GATE_FAILED: {exc}', file=sys.stderr)
        return 1
    finally:
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == '__main__':
    args = sys.argv[1:]
    skip_ci = '--skip-npm-ci' in args
    out = next((a.split('=', 1)[1] for a in args if a.startswith('--out=')), None)
    sys.exit(run_release(os.getcwd(), out_name=out, skip_npm_ci=skip_ci))
