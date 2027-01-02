"""Shared utilities: safe path containment, incremental cache, hashing, lexing."""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

SKIP_DIRS: Set[str] = {
    "node_modules", ".git", ".svn", ".hg", "dist", "build", "coverage",
    "snapshots", "artifacts", "logs", ".next", ".nuxt", ".svelte-kit",
    "vendor", ".builder-sandboxes", ".aistudio", ".cache", "tmp",
    "__pycache__", "project-vault", "venv", ".venv", "target", ".gradle",
    ".pytest_cache", ".mypy_cache", "__generated__",
}

# Root-only runtime folders skipped at depth 0 (never skip nested src/projects or templates/*/data)
ROOT_SKIP_DIRS: Set[str] = {"data", "projects", "workspace", "artifacts"}

SKIP_EXTS: Set[str] = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2",
    ".ttf", ".eot", ".mp3", ".mp4", ".wav", ".pdf", ".zip", ".tar", ".gz",
    ".sqlite", ".sqlite3", ".db", ".lock", ".pyc", ".so", ".dll", ".exe",
}

ALLOWED_CODE_EXTS: Set[str] = {
    ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte",
    ".py", ".sql", ".prisma", ".html", ".htm", ".css", ".scss",
    ".json", ".yml", ".yaml", ".sh", ".md", ".txt", ".env",
}

ALLOWED_FILENAMES: Set[str] = {
    "Dockerfile", "Makefile", "package.json", "tsconfig.json",
    "jsconfig.json", ".env", ".env.example", ".env.sample", ".env.template",
}

DEFAULT_MAX_FILES = 600
DEFAULT_MAX_BYTES = 512 * 1024
DEFAULT_MAX_DEPTH = 10


def norm_rel(p: str) -> str:
    s = str(p or "").replace("\\", "/").strip()
    while s.startswith("./"):
        s = s[2:]
    return s.lstrip("/")


def safe_resolve_root(source_dir: str) -> Path:
    root = Path(source_dir).resolve()
    if not root.exists() or not root.is_dir():
        raise ValueError(f"SOURCE_DIR_NOT_FOUND: {source_dir}")
    return root


def safe_resolve_child(root: Path, rel: str) -> Optional[Path]:
    clean = norm_rel(rel)
    if not clean or "\x00" in clean:
        return None
    parts = clean.split("/")
    if any(part == ".." for part in parts):
        return None
    if os.path.isabs(str(rel or "")):
        return None
    try:
        target = (root / clean).resolve()
    except OSError:
        return None
    try:
        target.relative_to(root)
    except ValueError:
        return None
    return target


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:16]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


def compute_source_hash(file_entries: List[Dict[str, Any]]) -> str:
    h = hashlib.sha256()
    for item in sorted(file_entries, key=lambda x: x["path"]):
        h.update(f"{item['path']}:{item['hash']}\n".encode("utf-8"))
    return h.hexdigest()[:16]


def walk_project_files(
    root: Path,
    max_files: int = DEFAULT_MAX_FILES,
    max_bytes: int = DEFAULT_MAX_BYTES,
    max_depth: int = DEFAULT_MAX_DEPTH,
    include_data_dir: bool = True,
    include_env_file: bool = False,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Walk project files safely without following symlinks outside root."""
    results: List[Dict[str, Any]] = []
    truncated = False

    def _walk(cur: Path, rel_prefix: str, depth: int) -> None:
        nonlocal truncated
        if depth > max_depth or len(results) >= max_files:
            if len(results) >= max_files:
                truncated = True
            return
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            if len(results) >= max_files:
                truncated = True
                return
            name = entry.name
            if entry.is_symlink():
                continue
            rel = f"{rel_prefix}/{name}" if rel_prefix else name
            if entry.is_dir(follow_symlinks=False):
                if name in SKIP_DIRS:
                    continue
                if depth == 0 and name in ROOT_SKIP_DIRS and not (include_data_dir and name == "data"):
                    continue
                if depth == 0 and name == "public":
                    _walk(Path(entry.path), rel, depth + 1)
                    continue
                if name == "downloads" and rel_prefix == "public":
                    continue
                if name.startswith(".") and name not in {".github"}:
                    continue
                _walk(Path(entry.path), rel, depth + 1)
            elif entry.is_file(follow_symlinks=False):
                ext = Path(name).suffix.lower()
                if ext in SKIP_EXTS:
                    continue
                if name == ".env" and not include_env_file:
                    # Include metadata flag for security scanner without reading secrets everywhere
                    results.append({
                        "path": rel,
                        "ext": ".env",
                        "size": 0,
                        "mtime_ns": 0,
                        "hash": "env-present",
                        "is_env": True,
                    })
                    continue
                if ext not in ALLOWED_CODE_EXTS and name not in ALLOWED_FILENAMES and not name.startswith("docker-compose"):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if st.st_size > max_bytes:
                    continue
                results.append({
                    "path": rel,
                    "ext": ext or name.lower(),
                    "size": st.st_size,
                    "mtime_ns": getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9)),
                    "is_env": name == ".env",
                })

    _walk(root, "", 0)
    return results, truncated


def read_text_safe(abs_path: Path, max_bytes: int = DEFAULT_MAX_BYTES) -> str:
    try:
        st = abs_path.stat()
        if st.st_size > max_bytes:
            return ""
        return abs_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def line_of_index(text: str, index: int) -> int:
    return text.count("\n", 0, max(0, index)) + 1


def detect_language(rel: str) -> str:
    name = Path(rel).name
    if name == "Dockerfile" or name.startswith("Dockerfile."):
        return "dockerfile"
    if name == "Makefile":
        return "makefile"
    ext = Path(rel).suffix.lower()
    mapping = {
        ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript",
        ".jsx": "javascript", ".ts": "typescript", ".tsx": "typescript",
        ".py": "python", ".html": "html", ".htm": "html",
        ".css": "css", ".scss": "scss", ".sql": "sql",
        ".json": "json", ".yml": "yaml", ".yaml": "yaml",
        ".sh": "shell", ".md": "markdown", ".txt": "text",
        ".vue": "vue", ".svelte": "svelte", ".prisma": "prisma",
    }
    return mapping.get(ext, "other")


def strip_js_comments(code: str) -> str:
    """Replace JS/TS comments with spaces/newlines preserving exact line numbers."""
    out: List[str] = []
    i = 0
    n = len(code)
    in_str: Optional[str] = None
    while i < n:
        ch = code[i]
        nxt = code[i + 1] if i + 1 < n else ""
        if in_str:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(nxt)
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and nxt == "/":
            while i < n and code[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            while i < n:
                if code[i] == "*" and i + 1 < n and code[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if code[i] == "\n" else " ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def load_cache(cache_dir: Optional[str], key: str) -> Optional[Dict[str, Any]]:
    if not cache_dir:
        return None
    try:
        fp = Path(cache_dir) / f"{re.sub(r'[^a-zA-Z0-9_-]', '_', key)[:64]}.json"
        if not fp.exists():
            return None
        return json.loads(fp.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def save_cache(cache_dir: Optional[str], key: str, data: Dict[str, Any]) -> None:
    if not cache_dir:
        return
    try:
        cdir = Path(cache_dir)
        cdir.mkdir(parents=True, exist_ok=True)
        fp = cdir / f"{re.sub(r'[^a-zA-Z0-9_-]', '_', key)[:64]}.json"
        tmp = fp.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, fp)
    except OSError:
        pass
