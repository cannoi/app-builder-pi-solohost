"""B1: AST Parser & Incremental Project Map.

- Python files (.py): parsed with stdlib `ast` module (full AST accuracy).
- JS/TS/ESM/CJS files: parsed with comment-stripped lexical structural extraction
  (imports, exports, functions, classes, Express/Fastify/http routes, client fetches, SQL refs).
- HTML/CSS/SQL/JSON/YAML/Dockerfile: structured asset, route, schema, and env signal extraction.
- Incremental cache keyed by (size, mtime_ns, sha256) stored in external `cacheDir` only.
"""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import EVIDENCE_INFERRED, EVIDENCE_VERIFIED, SCHEMA_VERSION
from .common import (
    compute_source_hash,
    detect_language,
    line_of_index,
    load_cache,
    read_text_safe,
    safe_resolve_root,
    save_cache,
    sha256_text,
    strip_js_comments,
    walk_project_files,
)

# JS/TS regexes run on comment-stripped text for dramatically lower false positives
_RE_JS_IMPORT_FROM = re.compile(
    r"""\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]{0,180}?\s+from\s+)?['"]([^'"]+)['"]""",
    re.MULTILINE,
)
_RE_JS_DYN_IMPORT = re.compile(r"""\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)""")
_RE_JS_EXPORT_FN = re.compile(
    r"""\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)"""
)
_RE_JS_FN_DECL = re.compile(r"""\b(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(""")
_RE_JS_CLASS_DECL = re.compile(r"""\bclass\s+([A-Za-z_$][\w$]*)\b""")
_RE_JS_ARROW_CONST = re.compile(
    r"""\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>"""
)
_RE_EXPRESS_ROUTE = re.compile(
    r"""\b([A-Za-z_$][\w$]*)\.(get|post|put|patch|delete|del|all|head|options|use)\s*\(\s*['"`](/[^'"`\s]*)['"`]""",
    re.IGNORECASE,
)
_RE_MANUAL_ROUTE = re.compile(
    r"""\b(?:pathname|req\.url|url\.pathname)\s*(?:===?|\.startsWith\s*\()\s*['"`](/[^'"`\s]*)['"`]"""
)
_RE_CLIENT_FETCH = re.compile(
    r"""\bfetch\s*\(\s*['"`](/api[^'"`\s?$]*|/[^'"`\s?$]*)['"`]|\bfetch\s*\(\s*`(/api[^`$]*)""",
    re.IGNORECASE,
)
_RE_FETCH_METHOD = re.compile(r"""method\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE)['"`]""", re.IGNORECASE)
_RE_SQL_CREATE_TABLE = re.compile(
    r"""CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"'[]?([A-Za-z_][A-Za-z0-9_]*)[`"'\]\s(]""",
    re.IGNORECASE,
)
_RE_SQL_REF = re.compile(
    r"""\b(?:FROM|INTO|UPDATE|JOIN)\s+[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?""",
    re.IGNORECASE,
)
_RE_ENV_VAR = re.compile(r"""\bprocess\.env\.([A-Z][A-Z0-9_]{1,48})\b|\bos\.(?:environ\.get|getenv)\s*\(\s*['"]([A-Z][A-Z0-9_]{1,48})['"]""")
_RE_HTML_ASSET = re.compile(r"""<(?:script|link|img|form)[^>]*?(?:src|href|action)\s*=\s*['"]([^'"]+)['"]""", re.IGNORECASE)

_SQL_STOP = {
    "select", "where", "set", "values", "into", "from", "table", "exists", "if",
    "not", "and", "or", "order", "group", "by", "limit", "offset", "as", "on",
    "sqlite_master", "sqlite_sequence", "dual", "this", "the", "a", "an",
    "req", "res", "err", "data", "body", "query", "params", "api", "state",
}


def _norm_route_path(p: str) -> str:
    s = str(p or "").strip().split("#")[0].split("?")[0]
    if len(s) > 1:
        s = s.rstrip("/")
    return s or "/"


def _parse_python_file(rel: str, text: str) -> Dict[str, Any]:
    imports: List[Dict[str, Any]] = []
    exports: List[str] = []
    symbols: List[Dict[str, Any]] = []
    routes: List[Dict[str, Any]] = []
    parse_error: Optional[str] = None
    tables: List[str] = []
    env_vars: List[str] = []

    try:
        tree = ast.parse(text, filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imports.append({"specifier": alias.name, "line": node.lineno, "kind": "import"})
            elif isinstance(node, ast.ImportFrom):
                mod = ("." * node.level) + (node.module or "")
                imports.append({
                    "specifier": mod,
                    "line": node.lineno,
                    "kind": "from",
                    "names": [a.name for a in node.names[:12]],
                })
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                symbols.append({"name": node.name, "kind": "function", "line": node.lineno, "endLine": getattr(node, "end_lineno", node.lineno)})
                if not node.name.startswith("_"):
                    exports.append(node.name)
                for dec in node.decorator_list:
                    if isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute):
                        if dec.func.attr in {"route", "get", "post", "put", "patch", "delete"} and dec.args:
                            if isinstance(dec.args[0], ast.Constant) and isinstance(dec.args[0].value, str):
                                method = dec.func.attr.upper() if dec.func.attr != "route" else "ANY"
                                routes.append({
                                    "method": method,
                                    "path": _norm_route_path(dec.args[0].value),
                                    "file": rel,
                                    "line": node.lineno,
                                    "handler": node.name,
                                    "evidenceLevel": EVIDENCE_VERIFIED,
                                })
            elif isinstance(node, ast.ClassDef):
                symbols.append({"name": node.name, "kind": "class", "line": node.lineno, "endLine": getattr(node, "end_lineno", node.lineno)})
                if not node.name.startswith("_"):
                    exports.append(node.name)
    except SyntaxError as exc:
        parse_error = f"SyntaxError line {exc.lineno}: {exc.msg}"

    for m in _RE_SQL_CREATE_TABLE.finditer(text):
        t = m.group(1)
        if t.lower() not in _SQL_STOP and t not in tables:
            tables.append(t)
    for m in _RE_ENV_VAR.finditer(text):
        v = m.group(1) or m.group(2)
        if v and v not in env_vars:
            env_vars.append(v)

    return {
        "language": "python",
        "parser": "python-ast",
        "parseError": parse_error,
        "imports": imports[:80],
        "exports": sorted(set(exports))[:60],
        "symbols": symbols[:120],
        "routes": routes[:60],
        "clientRefs": [],
        "tables": tables[:40],
        "tableRefs": [],
        "envVars": env_vars[:40],
        "assets": [],
        "evidenceLevel": EVIDENCE_VERIFIED if not parse_error else EVIDENCE_INFERRED,
    }


def _parse_js_file(rel: str, text: str, lang: str) -> Dict[str, Any]:
    clean = strip_js_comments(text)
    imports: List[Dict[str, Any]] = []
    seen_specs = set()
    for regex, kind in ((_RE_JS_IMPORT_FROM, "static"), (_RE_JS_DYN_IMPORT, "dynamic")):
        for m in regex.finditer(clean):
            spec = m.group(1)
            if not spec or spec in seen_specs:
                continue
            seen_specs.add(spec)
            imports.append({"specifier": spec, "line": line_of_index(clean, m.start()), "kind": kind})

    exports = sorted(set(m.group(1) for m in _RE_JS_EXPORT_FN.finditer(clean)))[:60]

    symbols: List[Dict[str, Any]] = []
    seen_sym = set()
    for regex, kind in ((_RE_JS_FN_DECL, "function"), (_RE_JS_CLASS_DECL, "class"), (_RE_JS_ARROW_CONST, "function")):
        for m in regex.finditer(clean):
            name = m.group(1)
            ln = line_of_index(clean, m.start())
            if (name, ln) in seen_sym:
                continue
            seen_sym.add((name, ln))
            symbols.append({"name": name, "kind": kind, "line": ln})
    symbols.sort(key=lambda s: s["line"])

    routes: List[Dict[str, Any]] = []
    is_client = rel.startswith("public/") or rel.startswith("static/")
    is_test = bool(re.search(r"(?:^|/)(?:tests?|__tests__|spec)/|\.(?:test|spec)\.[cm]?js$", rel))
    if not is_client and not is_test:
        for m in _RE_EXPRESS_ROUTE.finditer(clean):
            obj, meth, rpath = m.group(1).lower(), m.group(2).lower(), m.group(3)
            if obj in {"console", "math", "json", "object", "array", "map", "set", "cache", "headers", "localstorage"}:
                continue
            if meth == "del":
                meth = "delete"
            if meth == "use" and not rpath.startswith("/api") and rpath == "/":
                continue
            routes.append({
                "method": "ANY" if meth in {"use", "all"} else meth.upper(),
                "path": _norm_route_path(rpath),
                "kind": "prefix" if meth == "use" else "exact",
                "file": rel,
                "line": line_of_index(clean, m.start()),
                "evidenceLevel": EVIDENCE_VERIFIED,
            })
        for m in _RE_MANUAL_ROUTE.finditer(clean):
            routes.append({
                "method": "ANY",
                "path": _norm_route_path(m.group(1)),
                "kind": "manual",
                "file": rel,
                "line": line_of_index(clean, m.start()),
                "evidenceLevel": EVIDENCE_INFERRED,
            })

    client_refs: List[Dict[str, Any]] = []
    for m in _RE_CLIENT_FETCH.finditer(clean):
        rpath = m.group(1) or m.group(2)
        if not rpath:
            continue
        window = clean[m.start():m.start() + 180]
        mm = _RE_FETCH_METHOD.search(window)
        method = mm.group(1).upper() if mm else "GET"
        client_refs.append({
            "kind": "api" if rpath.startswith("/api") else "fetch",
            "method": method,
            "path": _norm_route_path(rpath),
            "dynamic": bool(m.group(2)),
            "file": rel,
            "line": line_of_index(clean, m.start()),
            "evidenceLevel": EVIDENCE_VERIFIED if not m.group(2) else EVIDENCE_INFERRED,
        })

    tables: List[str] = []
    for m in _RE_SQL_CREATE_TABLE.finditer(clean):
        t = m.group(1)
        if t.lower() not in _SQL_STOP and t not in tables:
            tables.append(t)
    table_refs: List[str] = []
    for m in _RE_SQL_REF.finditer(clean):
        t = m.group(1)
        if len(t) >= 2 and t.lower() not in _SQL_STOP and t not in table_refs:
            table_refs.append(t)

    env_vars = sorted(set(m.group(1) or m.group(2) for m in _RE_ENV_VAR.finditer(clean) if (m.group(1) or m.group(2))))[:40]

    return {
        "language": lang,
        "parser": "js-lexical-structural",
        "parseError": None,
        "imports": imports[:100],
        "exports": exports,
        "symbols": symbols[:120],
        "routes": routes[:80],
        "clientRefs": client_refs[:80],
        "tables": tables[:40],
        "tableRefs": table_refs[:40],
        "envVars": env_vars,
        "assets": [],
        "evidenceLevel": EVIDENCE_VERIFIED,
    }


def _parse_html_file(rel: str, text: str) -> Dict[str, Any]:
    assets: List[Dict[str, Any]] = []
    client_refs: List[Dict[str, Any]] = []
    for m in _RE_HTML_ASSET.finditer(text):
        ref = m.group(1).strip()
        if not ref or ref.startswith(("http://", "https://", "data:", "mailto:", "#", "javascript:")):
            continue
        ln = line_of_index(text, m.start())
        if ref.startswith("/api"):
            client_refs.append({"kind": "form", "method": "POST", "path": _norm_route_path(ref), "dynamic": False, "file": rel, "line": ln, "evidenceLevel": EVIDENCE_VERIFIED})
        else:
            assets.append({"ref": ref, "line": ln})
    # Also scan inline script fetches quickly
    if "<script" in text.lower():
        for m in _RE_CLIENT_FETCH.finditer(text):
            rpath = m.group(1) or m.group(2)
            if rpath and rpath.startswith("/api"):
                client_refs.append({
                    "kind": "api",
                    "method": "GET",
                    "path": _norm_route_path(rpath),
                    "dynamic": bool(m.group(2)),
                    "file": rel,
                    "line": line_of_index(text, m.start()),
                    "evidenceLevel": EVIDENCE_VERIFIED if not m.group(2) else EVIDENCE_INFERRED,
                })
    return {
        "language": "html",
        "parser": "html-regex-structural",
        "parseError": None,
        "imports": [],
        "exports": [],
        "symbols": [],
        "routes": [],
        "clientRefs": client_refs[:40],
        "tables": [],
        "tableRefs": [],
        "envVars": [],
        "assets": assets[:60],
        "evidenceLevel": EVIDENCE_VERIFIED,
    }


def _parse_sql_file(rel: str, text: str) -> Dict[str, Any]:
    tables = []
    for m in _RE_SQL_CREATE_TABLE.finditer(text):
        t = m.group(1)
        if t.lower() not in _SQL_STOP and t not in tables:
            tables.append(t)
    return {
        "language": "sql",
        "parser": "sql-ddl-extract",
        "parseError": None,
        "imports": [],
        "exports": [],
        "symbols": [],
        "routes": [],
        "clientRefs": [],
        "tables": tables[:60],
        "tableRefs": [],
        "envVars": [],
        "assets": [],
        "evidenceLevel": EVIDENCE_VERIFIED,
    }


def _parse_generic_file(rel: str, text: str, lang: str) -> Dict[str, Any]:
    env_vars = []
    if lang in {"yaml", "dockerfile", "shell"}:
        for m in _RE_ENV_VAR.finditer(text):
            v = m.group(1) or m.group(2)
            if v and v not in env_vars:
                env_vars.append(v)
    return {
        "language": lang,
        "parser": "metadata-only",
        "parseError": None,
        "imports": [],
        "exports": [],
        "symbols": [],
        "routes": [],
        "clientRefs": [],
        "tables": [],
        "tableRefs": [],
        "envVars": env_vars[:30],
        "assets": [],
        "evidenceLevel": EVIDENCE_VERIFIED if lang == "json" else EVIDENCE_INFERRED,
    }


def parse_file_entry(rel: str, text: str) -> Dict[str, Any]:
    lang = detect_language(rel)
    if lang == "python":
        return _parse_python_file(rel, text)
    if lang in {"javascript", "typescript", "vue", "svelte"}:
        return _parse_js_file(rel, text, lang)
    if lang == "html":
        return _parse_html_file(rel, text)
    if lang == "sql":
        return _parse_sql_file(rel, text)
    return _parse_generic_file(rel, text, lang)


def build_project_map(
    source_dir: str,
    cache_dir: Optional[str] = None,
    max_files: int = 400,
    changed_files: Optional[List[str]] = None,
    include_files_detail: bool = True,
) -> Dict[str, Any]:
    """Build or incrementally refresh the Project Map."""
    root = safe_resolve_root(source_dir)
    cache_key = f"b1_{sha256_text(str(root))}"
    prev_cache = load_cache(cache_dir, cache_key) or {}
    prev_files: Dict[str, Dict[str, Any]] = prev_cache.get("files", {}) if prev_cache.get("schemaVersion") == SCHEMA_VERSION else {}

    raw_files, truncated = walk_project_files(root, max_files=max_files, include_data_dir=True, include_env_file=False)
    changed_set = {str(p).replace("\\", "/").lstrip("./") for p in (changed_files or [])} if changed_files else None

    next_files: Dict[str, Dict[str, Any]] = {}
    hash_entries: List[Dict[str, Any]] = []
    reused = 0
    parsed = 0
    parse_errors: List[Dict[str, Any]] = []

    for meta in raw_files:
        rel = meta["path"]
        if meta.get("is_env"):
            continue
        prev = prev_files.get(rel)
        # Fast path: reuse cached parse when size & mtime_ns match and file not marked changed
        if (
            prev
            and prev.get("size") == meta["size"]
            and prev.get("mtime_ns") == meta["mtime_ns"]
            and prev.get("hash")
            and (changed_set is None or rel not in changed_set)
        ):
            next_files[rel] = prev
            hash_entries.append({"path": rel, "hash": prev["hash"]})
            reused += 1
            if prev.get("parseError"):
                parse_errors.append({"file": rel, "error": prev["parseError"]})
            continue

        text = read_text_safe(root / rel)
        fhash = sha256_text(text)
        if prev and prev.get("hash") == fhash and (changed_set is None or rel not in changed_set):
            entry = {**prev, "size": meta["size"], "mtime_ns": meta["mtime_ns"]}
            next_files[rel] = entry
            hash_entries.append({"path": rel, "hash": fhash})
            reused += 1
        else:
            info = parse_file_entry(rel, text)
            entry = {
                "path": rel,
                "size": meta["size"],
                "mtime_ns": meta["mtime_ns"],
                "hash": fhash,
                **info,
            }
            next_files[rel] = entry
            hash_entries.append({"path": rel, "hash": fhash})
            parsed += 1
        if entry.get("parseError"):
            parse_errors.append({"file": rel, "error": entry["parseError"]})

    removed = len(set(prev_files.keys()) - set(next_files.keys()))
    source_hash = compute_source_hash(hash_entries)

    routes: List[Dict[str, Any]] = []
    client_refs: List[Dict[str, Any]] = []
    tables_set = set()
    env_set = set()
    lang_counts: Dict[str, int] = {}

    for entry in next_files.values():
        lang = entry.get("language", "other")
        lang_counts[lang] = lang_counts.get(lang, 0) + 1
        routes.extend(entry.get("routes") or [])
        client_refs.extend(entry.get("clientRefs") or [])
        tables_set.update(entry.get("tables") or [])
        env_set.update(entry.get("envVars") or [])

    # Deduplicate routes
    seen_r = set()
    uniq_routes = []
    for r in routes:
        k = (r.get("method"), r.get("path"), r.get("file"))
        if k in seen_r:
            continue
        seen_r.add(k)
        uniq_routes.append(r)

    save_cache(cache_dir, cache_key, {
        "schemaVersion": SCHEMA_VERSION,
        "sourceHash": source_hash,
        "files": next_files,
    })

    # Optional package metadata
    pkg_info: Dict[str, Any] = {}
    pkg_path = root / "package.json"
    if pkg_path.exists():
        try:
            pkg = json.loads(read_text_safe(pkg_path))
            pkg_info = {
                "name": pkg.get("name"),
                "type": pkg.get("type", "commonjs"),
                "start": (pkg.get("scripts") or {}).get("start"),
                "dependencies": sorted((pkg.get("dependencies") or {}).keys())[:80],
            }
        except ValueError:
            pass

    return {
        "sourceHash": source_hash,
        "fileCount": len(next_files),
        "truncated": truncated,
        "languages": lang_counts,
        "package": pkg_info,
        "routes": uniq_routes[:150],
        "clientRefs": client_refs[:150],
        "tables": sorted(tables_set)[:80],
        "envVars": sorted(env_set)[:80],
        "parseErrors": parse_errors[:30],
        "incremental": {
            "hit": bool(prev_files) and parsed == 0 and removed == 0,
            "reusedFiles": reused,
            "parsedFiles": parsed,
            "removedFiles": removed,
        },
        "files": next_files if include_files_detail else {},
        "evidenceLevel": EVIDENCE_VERIFIED if not parse_errors else EVIDENCE_INFERRED,
    }
