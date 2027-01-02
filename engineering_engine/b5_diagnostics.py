"""B5: Multi-Language Static Diagnostics (Syntax, Imports, Case, JSON, SQL, HTML).

Single-pass batch verification with zero external pip dependencies:
- Python: real `ast.parse()` syntax diagnostics.
- JSON: strict `json.loads()`.
- JS/TS: bracket/quote balance check + broken relative import + ESM missing extension + Linux case mismatch.
- SQL: in-memory `sqlite3` DDL validation when `CREATE TABLE` statements exist.
- HTML: missing local asset reference warnings.
"""

from __future__ import annotations

import ast
import json
import os
import posixpath
import re
import sqlite3
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from . import EVIDENCE_INFERRED, EVIDENCE_VERIFIED
from .common import detect_language, line_of_index, read_text_safe, safe_resolve_root, strip_js_comments, walk_project_files

_JS_EXTS = (".js", ".mjs", ".cjs", ".json")
_RE_IMPORT = re.compile(
    r"""(?:\bimport\s+(?:[^'"]*?\s+from\s+)?|\bexport\s+[^'"]*?\s+from\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"](\.{1,2}/[^'"]+|\.{1,2})['"]"""
)
_RE_CREATE_TABLE_STMT = re.compile(r"""(CREATE\s+TABLE\s+[\s\S]*?;)\s*""", re.IGNORECASE)


def _check_js_brackets(clean_code: str) -> Optional[Tuple[int, str]]:
    """Verify balanced (), {}, [] ignoring string/template literals."""
    stack: List[Tuple[str, int]] = []
    pairs = {")": "(", "}": "{", "]": "["}
    i = 0
    n = len(clean_code)
    in_str: Optional[str] = None
    while i < n:
        ch = clean_code[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
            i += 1
            continue
        if ch in "({[":
            stack.append((ch, i))
        elif ch in ")}]":
            if not stack:
                return line_of_index(clean_code, i), f"Unexpected closing '{ch}'"
            top, _ = stack.pop()
            if top != pairs[ch]:
                return line_of_index(clean_code, i), f"Mismatched delimiter: expected closing for '{top}', got '{ch}'"
        i += 1
    if stack:
        top, pos = stack[-1]
        return line_of_index(clean_code, pos), f"Unclosed delimiter '{top}'"
    return None


def _is_esm(rel: str, text: str, pkg_type: str) -> bool:
    if rel.endswith(".mjs"):
        return True
    if rel.endswith(".cjs"):
        return False
    if pkg_type == "module":
        return True
    return bool(re.search(r"^\s*(?:import|export)\s", text, re.MULTILINE)) and "require(" not in text


def _resolve_import_diag(root: Path, from_rel: str, spec: str, esm: bool, dir_cache: Dict[str, Optional[List[str]]]) -> Optional[Dict[str, Any]]:
    norm = posixpath.normpath(posixpath.join(posixpath.dirname(from_rel), spec))
    if norm.startswith(".."):
        return None
    dir_rel = posixpath.dirname(norm)
    base = posixpath.basename(norm)
    if dir_rel not in dir_cache:
        dpath = root / ("" if dir_rel in ("", ".") else dir_rel)
        try:
            dir_cache[dir_rel] = os.listdir(dpath)
        except OSError:
            dir_cache[dir_rel] = None
    names = dir_cache[dir_rel]
    if names is None:
        return {"kind": "IMPORT_NOT_FOUND", "reason": "directory not found", "fix": None}
    has_ext = bool(re.search(r"\.[a-z0-9]+$", base, re.IGNORECASE))
    if base in names:
        tpath = root / norm
        if tpath.is_file():
            return None
        if tpath.is_dir():
            inner_key = norm
            if inner_key not in dir_cache:
                try:
                    dir_cache[inner_key] = os.listdir(tpath)
                except OSError:
                    dir_cache[inner_key] = None
            inner = dir_cache[inner_key] or []
            if "index.js" in inner:
                if esm:
                    return {"kind": "IMPORT_EXT", "reason": "directory import needs /index.js in ESM", "fix": spec.rstrip("/") + "/index.js"}
                return None
    if not has_ext:
        with_ext = [base + e for e in _JS_EXTS if (base + e) in names]
        if with_ext:
            if not esm:
                return None
            if len(with_ext) == 1:
                return {"kind": "IMPORT_EXT", "reason": "missing file extension (ESM requires it)", "fix": spec + with_ext[0][len(base):]}
            return {"kind": "IMPORT_NOT_FOUND", "reason": f"ambiguous: {', '.join(with_ext)}", "fix": None}
    lower = base.lower()
    case_matches = [nm for nm in names if nm.lower() == lower or (not has_ext and any(nm.lower() == lower + e for e in _JS_EXTS))]
    if len(case_matches) == 1:
        fixed = case_matches[0]
        if has_ext or esm:
            fixed_name = fixed
        else:
            fixed_name = re.sub(r"\.(?:c|m)?js$", "", fixed)
        return {"kind": "IMPORT_CASE", "reason": f"wrong letter case (file is {fixed})", "fix": spec[:len(spec) - len(base)] + fixed_name}
    return {"kind": "IMPORT_NOT_FOUND", "reason": "file not found", "fix": None}


def run_static_diagnostics(
    source_dir: str,
    checks: Optional[List[str]] = None,
    files_filter: Optional[List[str]] = None,
    max_files: int = 350,
) -> Dict[str, Any]:
    t0 = time.monotonic()
    root = safe_resolve_root(source_dir)
    active = set(checks or ["syntax", "imports", "json", "sql", "html"])

    pkg_type = "commonjs"
    pkg_fp = root / "package.json"
    if pkg_fp.exists():
        try:
            pkg_type = json.loads(read_text_safe(pkg_fp)).get("type", "commonjs")
        except ValueError:
            pass

    all_entries, truncated = walk_project_files(root, max_files=max_files, include_data_dir=False)
    filter_set = {str(f).replace("\\", "/").lstrip("./") for f in files_filter} if files_filter else None

    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    dir_cache: Dict[str, Optional[List[str]]] = {}
    checked = 0

    for meta in all_entries:
        rel = meta["path"]
        if meta.get("is_env"):
            continue
        if filter_set is not None and rel not in filter_set:
            continue
        lang = detect_language(rel)
        text = read_text_safe(root / rel)
        if not text:
            continue
        checked += 1

        if lang == "python" and "syntax" in active:
            try:
                ast.parse(text, filename=rel)
            except SyntaxError as exc:
                errors.append({
                    "kind": "SYNTAX_ERROR",
                    "severity": "error",
                    "file": rel,
                    "line": exc.lineno or 1,
                    "message": f"{rel}:{exc.lineno or 1} Python SyntaxError: {exc.msg}",
                    "suggestedFix": None,
                    "evidenceLevel": EVIDENCE_VERIFIED,
                })

        elif lang == "json" and "json" in active:
            try:
                json.loads(text)
            except ValueError as exc:
                errors.append({
                    "kind": "JSON_PARSE_ERROR",
                    "severity": "error",
                    "file": rel,
                    "line": getattr(exc, "lineno", 1) or 1,
                    "message": f"{rel}: Invalid JSON — {exc}",
                    "suggestedFix": None,
                    "evidenceLevel": EVIDENCE_VERIFIED,
                })

        elif lang in {"javascript", "typescript"}:
            clean = strip_js_comments(text)
            if "syntax" in active:
                # Only run heuristic bracket check on JS/TS when not containing regex literal confusion
                brk = _check_js_brackets(clean)
                if brk:
                    ln, msg = brk
                    warnings.append({
                        "kind": "BRACKET_BALANCE",
                        "severity": "warning",
                        "file": rel,
                        "line": ln,
                        "message": f"{rel}:{ln} {msg} (verify with node --check)",
                        "suggestedFix": None,
                        "evidenceLevel": EVIDENCE_INFERRED,
                    })
            if "imports" in active and not rel.startswith("public/") and lang == "javascript":
                esm = _is_esm(rel, clean, pkg_type)
                for m in _RE_IMPORT.finditer(clean):
                    spec = m.group(1)
                    is_req = "require" in m.group(0)
                    res = _resolve_import_diag(root, rel, spec, esm and not is_req, dir_cache)
                    if res:
                        ln = line_of_index(clean, m.start())
                        fix = res.get("fix")
                        errors.append({
                            "kind": res["kind"],
                            "severity": "error",
                            "file": rel,
                            "line": ln,
                            "spec": spec,
                            "fix": fix,
                            "reason": res["reason"],
                            "message": f"{rel}:{ln} imports \"{spec}\" — {res['reason']}" + (f" (did you mean \"{fix}\")" if fix else ""),
                            "suggestedFix": fix,
                            "evidenceLevel": EVIDENCE_VERIFIED,
                        })

        elif lang == "sql" and "sql" in active:
            conn = sqlite3.connect(":memory:")
            try:
                for m in _RE_CREATE_TABLE_STMT.finditer(text):
                    stmt = m.group(1)
                    # Skip Postgres/MySQL-specific syntax cleanly
                    if re.search(r"\b(?:SERIAL|BIGSERIAL|AUTO_INCREMENT|ENGINE\s*=|ENUM\s*\(|TIMESTAMPTZ|JSONB)\b", stmt, re.IGNORECASE):
                        continue
                    try:
                        conn.execute(stmt)
                    except sqlite3.Error as exc:
                        ln = line_of_index(text, m.start())
                        warnings.append({
                            "kind": "SQL_DDL_WARNING",
                            "severity": "warning",
                            "file": rel,
                            "line": ln,
                            "message": f"{rel}:{ln} SQLite DDL warning: {exc}",
                            "suggestedFix": None,
                            "evidenceLevel": EVIDENCE_INFERRED,
                        })
            finally:
                conn.close()

        elif lang == "html" and "html" in active:
            base_dir = "public" if rel.startswith("public/") else posixpath.dirname(rel)
            for m in re.finditer(r"""<(?:script|link)[^>]*?(?:src|href)\s*=\s*['"](/[^'":?#]+)['"]""", text, re.IGNORECASE):
                ref = m.group(1)
                if ref.startswith(("/api/", "/__", "//")):
                    continue
                candidate = root / (posixpath.join(base_dir, ref.lstrip("/")) if base_dir else ref.lstrip("/"))
                alt_candidate = root / ref.lstrip("/")
                if not candidate.exists() and not alt_candidate.exists():
                    ln = line_of_index(text, m.start())
                    warnings.append({
                        "kind": "HTML_ASSET_MISSING",
                        "severity": "warning",
                        "file": rel,
                        "line": ln,
                        "message": f"{rel}:{ln} references local asset \"{ref}\" not found on disk",
                        "suggestedFix": None,
                        "evidenceLevel": EVIDENCE_INFERRED,
                    })

    return {
        "ok": len(errors) == 0,
        "checked": checked,
        "truncated": truncated,
        "errors": errors[:50],
        "warnings": warnings[:50],
        "durationMs": round((time.monotonic() - t0) * 1000, 2),
        "evidenceLevel": EVIDENCE_VERIFIED,
    }
