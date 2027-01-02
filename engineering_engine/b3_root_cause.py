"""B3: Evidence-Based Root Cause Analysis.

Combines B1 Project Map, B2 Dependency/Call Graph, B5 Static Diagnostics, and runtime
stderr/HTTP failure evidence into ranked hypotheses.
Preserves v1.52.0 A3 strict evidence gating:
- NEVER emits `rootCauseRef` without verifiable `file:line` or runtime evidence.
- Strictly distinguishes VERIFIED / INFERRED / UNVERIFIED / UNKNOWN.
- Returns focused `recommendedScope` (never dumps full Project Map to AI).
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Set

from . import EVIDENCE_INFERRED, EVIDENCE_UNVERIFIED, EVIDENCE_VERIFIED
from .b1_ast_map import build_project_map
from .b2_graph_trace import build_dependency_graph, compute_impacted_files
from .b5_diagnostics import run_static_diagnostics
from .common import read_text_safe, safe_resolve_root

_RE_STACK_LOC = re.compile(r"""(?:file://)?(?:/app/|[A-Za-z]:\\)?([A-Za-z0-9_./-]+\.(?:js|mjs|cjs|ts|py)):(\d+)(?::\d+)?""")


def _extract_route_matches(pmap: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Find UI fetch('/api/...') calls that have no matching server route."""
    server_routes = pmap.get("routes") or []
    if not server_routes and not (pmap.get("clientRefs") or []):
        return []
    unmatched: List[Dict[str, Any]] = []
    for ref in pmap.get("clientRefs") or []:
        if ref.get("kind") != "api":
            continue
        rpath = str(ref.get("path") or "")
        if not rpath.startswith("/api/") or rpath.startswith("/api/auth/"):
            continue
        base = "/".join(rpath.split("/")[:3])
        matched = False
        for sr in server_routes:
            sp = str(sr.get("path") or "")
            if sp == rpath or sp == base or rpath.startswith(sp.rstrip("/") + "/") or (ref.get("dynamic") and sp.startswith(rpath.rstrip("/"))):
                matched = True
                break
            # Support :id param segments
            if ":" in sp:
                rx = "^" + re.sub(r":[A-Za-z0-9_]+", r"[^/]+", re.escape(sp).replace(r"\:", ":")) + "$"
                if re.match(rx, rpath):
                    matched = True
                    break
        if not matched:
            unmatched.append(ref)
    return unmatched[:12]


def analyze_root_cause(
    source_dir: str,
    cache_dir: Optional[str] = None,
    user_requirement: str = "",
    logs: str = "",
    http_failures: Optional[List[Dict[str, Any]]] = None,
    max_files: int = 350,
) -> Dict[str, Any]:
    root = safe_resolve_root(source_dir)
    pmap = build_project_map(source_dir, cache_dir=cache_dir, max_files=max_files, include_files_detail=True)
    graph = build_dependency_graph(pmap)
    diag = run_static_diagnostics(source_dir, checks=["syntax", "imports", "json"], max_files=max_files)

    hypotheses: List[Dict[str, Any]] = []
    evidence: List[Dict[str, Any]] = []
    scope_files: Set[str] = set()
    files_map = pmap.get("files") or {}

    # 1. Static import / syntax / JSON errors (VERIFIED)
    for err in (diag.get("errors") or [])[:6]:
        fp = err.get("file")
        ln = err.get("line") or 1
        ref = f"{fp}:{ln}"
        scope_files.add(fp)
        ev_item = {
            "kind": err.get("kind"),
            "ref": ref,
            "file": fp,
            "line": ln,
            "message": err.get("message"),
            "evidenceLevel": EVIDENCE_VERIFIED,
        }
        evidence.append(ev_item)
        hypotheses.append({
            "layer": "STATIC_SYNTAX" if "SYNTAX" in str(err.get("kind")) or "JSON" in str(err.get("kind")) else "IMPORT_MODULE",
            "score": 95,
            "rootCauseRef": ref,
            "summary": err.get("message"),
            "suggestedFix": err.get("suggestedFix"),
            "evidenceLevel": EVIDENCE_VERIFIED,
        })

    # 2. Runtime log pattern checks (stack trace -> file:line)
    log_text = str(logs or "")
    if log_text:
        if re.search(r"EADDRINUSE|address already in use", log_text, re.IGNORECASE):
            evidence.append({"kind": "PORT_CONFLICT", "ref": "runtime:stderr", "message": "Port already in use (EADDRINUSE)", "evidenceLevel": EVIDENCE_VERIFIED})
            hypotheses.append({
                "layer": "RUNTIME_ENV",
                "score": 92,
                "rootCauseRef": "runtime:PORT_CONFLICT",
                "summary": "Server failed to bind because the port is already in use; ensure process.env.PORT || 8080 is used.",
                "suggestedFix": "Read process.env.PORT || 8080 and bind 0.0.0.0.",
                "evidenceLevel": EVIDENCE_VERIFIED,
            })
        if re.search(r"\.all\(\)\.rows|Cannot read properties of undefined \(reading 'rows'\)", log_text, re.IGNORECASE):
            evidence.append({"kind": "SQLITE_ROWS_BUG", "ref": "runtime:stderr", "message": "node:sqlite .all() returns an Array directly, not { rows }", "evidenceLevel": EVIDENCE_VERIFIED})
            hypotheses.append({
                "layer": "BACKEND_DATA",
                "score": 94,
                "rootCauseRef": "runtime:SQLITE_ROWS_BUG",
                "summary": "node:sqlite DatabaseSync.prepare().all() returns rows array directly (use result, not result.rows).",
                "suggestedFix": "Replace .all().rows with .all().",
                "evidenceLevel": EVIDENCE_VERIFIED,
            })
        for m in _RE_STACK_LOC.finditer(log_text):
            raw_fp, ln_str = m.group(1), m.group(2)
            # Match against project files by suffix
            matched_fp = next((f for f in files_map if raw_fp == f or raw_fp.endswith("/" + f)), None)
            if matched_fp:
                ln = int(ln_str)
                ref = f"{matched_fp}:{ln}"
                scope_files.add(matched_fp)
                if not any(e.get("ref") == ref for e in evidence):
                    evidence.append({"kind": "STACK_FRAME", "ref": ref, "file": matched_fp, "line": ln, "message": f"Stack frame points to {ref}", "evidenceLevel": EVIDENCE_VERIFIED})
                    hypotheses.append({
                        "layer": "RUNTIME_EXCEPTION",
                        "score": 88,
                        "rootCauseRef": ref,
                        "summary": f"Runtime stack trace directly implicates {ref}.",
                        "suggestedFix": None,
                        "evidenceLevel": EVIDENCE_VERIFIED,
                    })
                if len(scope_files) >= 6:
                    break

    # 3. Source check for node:sqlite `.all().rows` bug (VERIFIED static evidence)
    for rel, info in files_map.items():
        if info.get("language") != "javascript":
            continue
        text = read_text_safe(root / rel)
        if not text:
            continue
        m_rows = re.search(r"\.all\s*\([^)]*\)\s*\.rows\b", text)
        if m_rows:
            ln = text.count("\n", 0, m_rows.start()) + 1
            ref = f"{rel}:{ln}"
            scope_files.add(rel)
            evidence.append({"kind": "SQLITE_ROWS_BUG", "ref": ref, "file": rel, "line": ln, "message": "`.all().rows` returns undefined with node:sqlite", "evidenceLevel": EVIDENCE_VERIFIED})
            hypotheses.append({
                "layer": "BACKEND_DATA",
                "score": 96,
                "rootCauseRef": ref,
                "summary": f"{ref} accesses `.rows` on node:sqlite `.all()`, which returns an array directly.",
                "suggestedFix": "Remove `.rows` after `.all(...)`.",
                "evidenceLevel": EVIDENCE_VERIFIED,
            })

    # 4. HTTP failure records
    for hf in (http_failures or [])[:6]:
        route = str(hf.get("route") or hf.get("url") or "")
        status = int(hf.get("status") or 0)
        if status >= 400:
            evidence.append({"kind": "HTTP_FAILURE", "ref": f"http:{status}:{route}", "message": f"HTTP {status} on {route}", "evidenceLevel": EVIDENCE_VERIFIED})
            layer = "BACKEND_API" if status >= 500 else "API_CONTRACT"
            # Locate matching server file for route
            owner = next((r["file"] for r in (pmap.get("routes") or []) if r.get("path") == route), None)
            if owner:
                scope_files.add(owner)
            hypotheses.append({
                "layer": layer,
                "score": 85 if status >= 500 else 78,
                "rootCauseRef": owner or f"http:{route}",
                "summary": f"Endpoint {route} returned HTTP {status}.",
                "suggestedFix": None,
                "evidenceLevel": EVIDENCE_VERIFIED if owner else EVIDENCE_INFERRED,
            })

    # 5. Unmatched UI -> API fetch calls (INFERRED)
    unmatched = _extract_route_matches(pmap)
    for ref in unmatched[:4]:
        fp = ref["file"]
        ln = ref["line"]
        loc = f"{fp}:{ln}"
        scope_files.add(fp)
        evidence.append({
            "kind": "UNMATCHED_API_ROUTE",
            "ref": loc,
            "file": fp,
            "line": ln,
            "message": f"Client calls {ref.get('method')} {ref.get('path')} with no matching static server route",
            "evidenceLevel": EVIDENCE_INFERRED,
        })
        hypotheses.append({
            "layer": "API_CONTRACT",
            "score": 72,
            "rootCauseRef": loc,
            "summary": f"Frontend calls {ref.get('path')} at {loc}, but no matching server route was statically verified.",
            "suggestedFix": f"Implement or fix the route handler for {ref.get('path')}.",
            "evidenceLevel": EVIDENCE_INFERRED,
        })

    hypotheses.sort(key=lambda h: (-h["score"], 0 if h["evidenceLevel"] == EVIDENCE_VERIFIED else 1))
    top = hypotheses[0] if hypotheses else None
    has_verified = any(e.get("evidenceLevel") == EVIDENCE_VERIFIED for e in evidence)
    impacted = compute_impacted_files(graph, sorted(scope_files), max_depth=2) if scope_files else []
    recommended_scope = sorted(scope_files | set(impacted[:6]))[:12]

    # Strict A3 gate: never claim verified root cause without verifiable evidence
    if top and (has_verified or top["evidenceLevel"] == EVIDENCE_INFERRED):
        root_cause_ref = top["rootCauseRef"]
        layer = top["layer"]
        ev_level = top["evidenceLevel"]
        insufficient = False
    else:
        root_cause_ref = None
        layer = "UNKNOWN"
        ev_level = EVIDENCE_UNVERIFIED
        insufficient = True

    return {
        "sourceHash": pmap["sourceHash"],
        "userRequirement": str(user_requirement or "")[:300],
        "rootCauseRef": root_cause_ref,
        "layer": layer,
        "evidenceLevel": ev_level,
        "evidenceInsufficient": insufficient,
        "evidence": evidence[:16],
        "hypotheses": hypotheses[:6],
        "recommendedScope": recommended_scope,
        "incremental": pmap["incremental"],
    }
