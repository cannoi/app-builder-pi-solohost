"""B4: Backend Contract Verification & Payload Inference.

- Static phase: parses SQLite DDL in-memory (`sqlite3`) to extract real table columns,
  infers required POST/PUT payload fields, and cross-checks UI `fetch('/api/...')` calls
  against declared backend routes.
- Optional live probe phase: strictly loopback-only (`127.0.0.1` / `localhost`),
  never external SSRF, read-only GET probes for `/health` and candidate GET routes.
"""

from __future__ import annotations

import json
import re
import sqlite3
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

from . import EVIDENCE_INFERRED, EVIDENCE_UNVERIFIED, EVIDENCE_VERIFIED
from .b1_ast_map import build_project_map
from .common import read_text_safe, safe_resolve_root

_RE_CREATE_TABLE_STMT = re.compile(r"""(CREATE\s+TABLE\s+[\s\S]*?;)\s*""", re.IGNORECASE)
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _infer_schemas_sqlite(root, pmap: Dict[str, Any]) -> Dict[str, List[Dict[str, Any]]]:
    schemas: Dict[str, List[Dict[str, Any]]] = {}
    conn = sqlite3.connect(":memory:")
    try:
        for rel, info in (pmap.get("files") or {}).items():
            if info.get("language") not in {"javascript", "sql", "python"}:
                continue
            text = read_text_safe(root / rel)
            if "CREATE TABLE" not in text.upper():
                continue
            for m in _RE_CREATE_TABLE_STMT.finditer(text):
                stmt = m.group(1)
                if re.search(r"\b(?:SERIAL|BIGSERIAL|AUTO_INCREMENT|ENGINE\s*=|ENUM\s*\(|TIMESTAMPTZ|JSONB)\b", stmt, re.IGNORECASE):
                    continue
                try:
                    conn.execute(stmt)
                except sqlite3.Error:
                    continue
        for (tbl,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall():
            cols = []
            for cid, name, ctype, notnull, dflt, pk in conn.execute(f'PRAGMA table_info("{tbl}")').fetchall():
                cols.append({"name": name, "type": ctype, "required": bool(notnull and dflt is None and not pk), "pk": bool(pk)})
            schemas[tbl] = cols
    finally:
        conn.close()
    return schemas


def _route_matches_client(ref: Dict[str, Any], server_routes: List[Dict[str, Any]]) -> bool:
    p = str(ref.get("path") or "")
    base = "/".join(p.split("/")[:3])
    for sr in server_routes:
        sp = str(sr.get("path") or "")
        if sp == p or sp == base or p.startswith(sp.rstrip("/") + "/") or (ref.get("dynamic") and sp.startswith(p.rstrip("/"))):
            return True
        if ":" in sp:
            rx = "^" + re.sub(r":[A-Za-z0-9_]+", r"[^/]+", re.escape(sp).replace(r"\:", ":")) + "$"
            if re.match(rx, p):
                return True
    return False


def _probe_loopback(base_url: str, routes: List[str], timeout_sec: float = 2.5) -> List[Dict[str, Any]]:
    parsed = urllib.parse.urlparse(base_url)
    if parsed.scheme not in {"http", "https"} or (parsed.hostname or "").lower() not in _LOOPBACK_HOSTS:
        raise ValueError("BLOCKED_NON_LOOPBACK_PROBE_URL")
    results: List[Dict[str, Any]] = []
    targets = ["/health"] + [r for r in routes if r.startswith("/api/") and ":" not in r and r != "/health"][:6]
    for path in dict.fromkeys(targets):
        url = f"{base_url.rstrip('/')}{path}"
        req = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                ctype = resp.headers.get("Content-Type", "")
                raw = resp.read(8192).decode("utf-8", errors="replace")
                is_json = "application/json" in ctype.lower()
                kind = "OK"
                if path.startswith("/api/") and not is_json and "<html" in raw.lower():
                    kind = "HTML_INSTEAD_OF_JSON"
                elif is_json:
                    try:
                        json.loads(raw)
                    except ValueError:
                        kind = "INVALID_JSON"
                results.append({"route": path, "status": resp.status, "kind": kind, "evidenceLevel": EVIDENCE_VERIFIED})
        except urllib.error.HTTPError as exc:
            kind = "ROUTE_NOT_FOUND" if exc.code == 404 else ("HTTP_500" if exc.code >= 500 else "HTTP_ERROR")
            results.append({"route": path, "status": exc.code, "kind": kind, "evidenceLevel": EVIDENCE_VERIFIED})
        except Exception as exc:
            results.append({"route": path, "status": 0, "kind": "CONNECTION_ERROR", "error": str(exc)[:160], "evidenceLevel": EVIDENCE_INFERRED})
    return results


def verify_backend_contract(
    source_dir: str,
    cache_dir: Optional[str] = None,
    base_url: Optional[str] = None,
    max_files: int = 350,
) -> Dict[str, Any]:
    root = safe_resolve_root(source_dir)
    pmap = build_project_map(source_dir, cache_dir=cache_dir, max_files=max_files, include_files_detail=True)
    server_routes = pmap.get("routes") or []
    client_api_refs = [r for r in (pmap.get("clientRefs") or []) if r.get("kind") == "api" and not str(r.get("path") or "").startswith("/api/auth/")]
    schemas = _infer_schemas_sqlite(root, pmap)

    missing_endpoints: List[Dict[str, Any]] = []
    for ref in client_api_refs:
        if not _route_matches_client(ref, server_routes):
            missing_endpoints.append({
                "path": ref.get("path"),
                "method": ref.get("method"),
                "file": ref.get("file"),
                "line": ref.get("line"),
                "evidenceLevel": EVIDENCE_INFERRED,
            })

    # Detect inferred required payload fields per SQLite table
    payload_hints = {
        tbl: [c["name"] for c in cols if c["required"]]
        for tbl, cols in schemas.items()
    }

    # Check static `.all().rows` mismatch
    rows_bugs: List[str] = []
    for rel, info in (pmap.get("files") or {}).items():
        if info.get("language") != "javascript":
            continue
        text = read_text_safe(root / rel)
        if re.search(r"\.all\s*\([^)]*\)\s*\.rows\b", text):
            rows_bugs.append(rel)

    probe_results: List[Dict[str, Any]] = []
    probe_error: Optional[str] = None
    if base_url:
        try:
            get_routes = [r["path"] for r in server_routes if r.get("method") in {"GET", "ANY"}]
            probe_results = _probe_loopback(base_url, get_routes)
        except ValueError as exc:
            probe_error = str(exc)

    blocked_by_runtime = any(p.get("kind") in {"HTTP_500", "HTML_INSTEAD_OF_JSON", "INVALID_JSON"} for p in probe_results) or bool(rows_bugs)
    ok = (not missing_endpoints) and (not blocked_by_runtime) and (probe_error is None)

    return {
        "ok": ok,
        "sourceHash": pmap["sourceHash"],
        "serverRouteCount": len(server_routes),
        "clientApiCallCount": len(client_api_refs),
        "missingEndpoints": missing_endpoints[:20],
        "tables": schemas,
        "payloadHints": payload_hints,
        "sqliteRowsBugs": rows_bugs[:10],
        "probeResults": probe_results,
        "probeError": probe_error,
        "blockedByRuntime": blocked_by_runtime,
        "incremental": pmap["incremental"],
        "evidenceLevel": EVIDENCE_VERIFIED if probe_results else (EVIDENCE_INFERRED if (server_routes or schemas) else EVIDENCE_UNVERIFIED),
    }
