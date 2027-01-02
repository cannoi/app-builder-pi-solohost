"""B2: Dependency Graph, Symbol Call Graph & Execution Flow Trace.

Builds on B1 Project Map:
- Resolves relative ESM/CJS/Python imports to project files (forward & reverse edges).
- Finds symbol definitions and callers across JS/TS/Python using comment-stripped token scanning.
- Performs bounded BFS execution trace from route/symbol/selector to downstream files & DB tables.
"""

from __future__ import annotations

import posixpath
import re
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from . import EVIDENCE_INFERRED, EVIDENCE_UNVERIFIED, EVIDENCE_VERIFIED
from .b1_ast_map import build_project_map
from .common import line_of_index, read_text_safe, safe_resolve_root, strip_js_comments

_RESOLVE_EXTS = (
    ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".py",
    "/index.js", "/index.mjs", "/index.ts", "/index.tsx", "/__init__.py",
)


def _resolve_local(from_rel: str, spec: str, file_set: Set[str]) -> Optional[str]:
    if not spec:
        return None
    if spec.startswith("."):
        base_dir = posixpath.dirname(from_rel)
        raw = posixpath.normpath(posixpath.join("" if base_dir == "." else base_dir, spec))
        if raw.startswith(".."):
            return None
        if raw in file_set:
            return raw
        for ext in _RESOLVE_EXTS:
            cand = raw + ext
            if cand in file_set:
                return cand
    return None


def build_dependency_graph(pmap: Dict[str, Any]) -> Dict[str, Any]:
    files_map: Dict[str, Dict[str, Any]] = pmap.get("files") or {}
    file_set = set(files_map.keys())
    forward: Dict[str, List[str]] = {}
    reverse: Dict[str, List[str]] = {}
    broken: List[Dict[str, Any]] = []
    external_pkgs: Set[str] = set()
    edge_count = 0

    for rel, info in files_map.items():
        fwd_list: List[str] = []
        for imp in info.get("imports") or []:
            spec = str(imp.get("specifier") or "")
            if not spec:
                continue
            if spec.startswith("."):
                target = _resolve_local(rel, spec, file_set)
                if target:
                    if target not in fwd_list:
                        fwd_list.append(target)
                        edge_count += 1
                    rev = reverse.setdefault(target, [])
                    if rel not in rev:
                        rev.append(rel)
                else:
                    # Skip browser URL-relative imports inside public/
                    if not rel.startswith("public/"):
                        broken.append({
                            "from": rel,
                            "specifier": spec,
                            "line": imp.get("line"),
                            "evidenceLevel": EVIDENCE_VERIFIED,
                        })
            elif not spec.startswith(("node:", "/", "#")):
                pkg = "/".join(spec.split("/")[:2]) if spec.startswith("@") else spec.split("/")[0]
                external_pkgs.add(pkg)
        if fwd_list:
            forward[rel] = sorted(fwd_list)

    for k in list(reverse.keys()):
        reverse[k] = sorted(reverse[k])

    return {
        "nodeCount": len(files_map),
        "edgeCount": edge_count,
        "forward": forward,
        "reverse": reverse,
        "brokenImports": broken[:40],
        "externalPackages": sorted(external_pkgs)[:80],
    }


def find_symbol_callers(
    root: Path,
    pmap: Dict[str, Any],
    symbol: str,
    limit: int = 40,
) -> Dict[str, Any]:
    sym = str(symbol or "").strip()
    if not sym or not re.match(r"^[A-Za-z_$][\w$]*$", sym):
        return {"symbol": sym, "definitions": [], "callers": [], "evidenceLevel": EVIDENCE_UNVERIFIED}

    files_map: Dict[str, Dict[str, Any]] = pmap.get("files") or {}
    definitions: List[Dict[str, Any]] = []
    callers: List[Dict[str, Any]] = []
    re_call = re.compile(rf"\b{re.escape(sym)}\s*\(")
    re_ref = re.compile(rf"\b{re.escape(sym)}\b")

    for rel, info in sorted(files_map.items()):
        lang = info.get("language")
        if lang not in {"javascript", "typescript", "python", "vue", "svelte"}:
            continue
        for s in info.get("symbols") or []:
            if s.get("name") == sym:
                definitions.append({"file": rel, "line": s.get("line"), "kind": s.get("kind"), "evidenceLevel": EVIDENCE_VERIFIED})
        if len(callers) >= limit:
            continue
        raw = read_text_safe(root / rel)
        if not raw or sym not in raw:
            continue
        clean = strip_js_comments(raw) if lang != "python" else raw
        for m in re_call.finditer(clean):
            ln = line_of_index(clean, m.start())
            if any(d["file"] == rel and d["line"] == ln for d in definitions):
                continue
            callers.append({"file": rel, "line": ln, "kind": "call", "evidenceLevel": EVIDENCE_VERIFIED})
            if len(callers) >= limit:
                break
        if len(callers) < limit and not callers:
            for m in re_ref.finditer(clean):
                ln = line_of_index(clean, m.start())
                if any(d["file"] == rel and d["line"] == ln for d in definitions):
                    continue
                callers.append({"file": rel, "line": ln, "kind": "reference", "evidenceLevel": EVIDENCE_INFERRED})
                if len(callers) >= limit:
                    break

    ev = EVIDENCE_VERIFIED if (definitions or any(c["evidenceLevel"] == EVIDENCE_VERIFIED for c in callers)) else (
        EVIDENCE_INFERRED if callers else EVIDENCE_UNVERIFIED
    )
    return {
        "symbol": sym,
        "definitions": definitions[:20],
        "callers": callers[:limit],
        "evidenceLevel": ev,
    }


def trace_execution_flow(
    pmap: Dict[str, Any],
    graph: Dict[str, Any],
    entry_value: str,
    max_depth: int = 5,
    max_hops: int = 24,
) -> Dict[str, Any]:
    """Bounded BFS trace from a route (/api/...), file path, or symbol."""
    target = str(entry_value or "").strip()
    if not target:
        return {"entry": target, "hops": [], "tables": [], "truncated": False, "evidenceLevel": EVIDENCE_UNVERIFIED}

    files_map: Dict[str, Dict[str, Any]] = pmap.get("files") or {}
    forward: Dict[str, List[str]] = graph.get("forward") or {}
    seed_files: List[Tuple[str, str]] = []

    if target in files_map:
        seed_files.append((target, "file"))
    else:
        for r in pmap.get("routes") or []:
            if r.get("path") == target or target in str(r.get("path") or ""):
                seed_files.append((r["file"], f"route:{r.get('method')} {r.get('path')}:{r.get('line')}"))
        if not seed_files:
            for ref in pmap.get("clientRefs") or []:
                if ref.get("path") == target or target in str(ref.get("path") or ""):
                    seed_files.append((ref["file"], f"clientRef:{ref.get('path')}:{ref.get('line')}"))
        if not seed_files:
            for rel, info in files_map.items():
                if any(s.get("name") == target for s in (info.get("symbols") or [])):
                    seed_files.append((rel, f"symbol:{target}"))

    if not seed_files:
        return {"entry": target, "hops": [], "tables": [], "truncated": False, "evidenceLevel": EVIDENCE_UNVERIFIED}

    q = deque()
    seen = set()
    hops: List[Dict[str, Any]] = []
    tables: Set[str] = set()
    truncated = False

    for f, reason in seed_files[:6]:
        if f not in seen:
            seen.add(f)
            q.append((f, 0, reason))

    while q:
        cur, depth, reason = q.popleft()
        if len(hops) >= max_hops:
            truncated = True
            break
        info = files_map.get(cur) or {}
        ftables = (info.get("tables") or []) + (info.get("tableRefs") or [])
        tables.update(ftables)
        hops.append({
            "file": cur,
            "depth": depth,
            "via": reason,
            "tables": sorted(set(ftables))[:8],
            "evidenceLevel": EVIDENCE_VERIFIED if depth == 0 else EVIDENCE_INFERRED,
        })
        if depth >= max_depth:
            continue
        for nxt in forward.get(cur) or []:
            if nxt not in seen:
                seen.add(nxt)
                q.append((nxt, depth + 1, f"import:{cur}->{nxt}"))

    return {
        "entry": target,
        "hops": hops,
        "tables": sorted(tables)[:20],
        "truncated": truncated,
        "evidenceLevel": EVIDENCE_VERIFIED if hops else EVIDENCE_UNVERIFIED,
    }


def compute_impacted_files(graph: Dict[str, Any], changed_files: List[str], max_depth: int = 3) -> List[str]:
    reverse: Dict[str, List[str]] = graph.get("reverse") or {}
    seen = set(changed_files)
    q = deque((f, 0) for f in changed_files)
    impacted: List[str] = []
    while q:
        cur, depth = q.popleft()
        if depth >= max_depth:
            continue
        for caller in reverse.get(cur) or []:
            if caller not in seen:
                seen.add(caller)
                impacted.append(caller)
                q.append((caller, depth + 1))
    return sorted(impacted)[:40]


def analyze_graph_and_trace(
    source_dir: str,
    cache_dir: Optional[str] = None,
    symbol: Optional[str] = None,
    entry: Optional[str] = None,
    changed_files: Optional[List[str]] = None,
    max_files: int = 400,
) -> Dict[str, Any]:
    root = safe_resolve_root(source_dir)
    pmap = build_project_map(source_dir, cache_dir=cache_dir, max_files=max_files, include_files_detail=True)
    graph = build_dependency_graph(pmap)

    result: Dict[str, Any] = {
        "sourceHash": pmap["sourceHash"],
        "incremental": pmap["incremental"],
        "graph": {
            "nodeCount": graph["nodeCount"],
            "edgeCount": graph["edgeCount"],
            "brokenImports": graph["brokenImports"],
            "externalPackages": graph["externalPackages"],
        },
        "forwardSample": {k: v[:12] for k, v in list(graph["forward"].items())[:40]},
        "reverseSample": {k: v[:12] for k, v in list(graph["reverse"].items())[:40]},
    }
    if symbol:
        result["symbolCallers"] = find_symbol_callers(root, pmap, symbol)
    if entry:
        result["executionTrace"] = trace_execution_flow(pmap, graph, entry)
    if changed_files:
        result["impactedFiles"] = compute_impacted_files(graph, changed_files)
    result["evidenceLevel"] = EVIDENCE_VERIFIED if graph["nodeCount"] > 0 else EVIDENCE_UNVERIFIED
    return result
