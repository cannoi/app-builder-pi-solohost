"""B7: Read-Only Patch / Diff Analysis & Pre-Write Validation.

CRITICAL: Python NEVER modifies project files.
Node.js owns all writes, commits, snapshots, and rollbacks via `task-sandbox.js`.
This module validates candidate edits for path safety, forbidden paths (UI freeze),
match ambiguity, unified diff generation, and post-patch syntax sanity.
"""

from __future__ import annotations

import ast
import difflib
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import EVIDENCE_INFERRED, EVIDENCE_VERIFIED
from .b5_diagnostics import _check_js_brackets
from .common import detect_language, norm_rel, read_text_safe, safe_resolve_child, safe_resolve_root, strip_js_comments

_PROTECTED_RE = re.compile(r"^(?:\.env$|.*\/(?:\.env$|id_rsa)|node_modules\/)", re.IGNORECASE)


def _matches_glob(rel: str, pattern: str) -> bool:
    pat = norm_rel(pattern)
    if not pat:
        return False
    if pat.endswith("/**"):
        return rel.startswith(pat[:-2])
    rx = "^" + re.escape(pat).replace(r"\*\*", ".*").replace(r"\*", "[^/]*") + "$"
    return bool(re.match(rx, rel))


def validate_patch(
    source_dir: str,
    edits: List[Dict[str, Any]],
    forbid_paths: Optional[List[str]] = None,
) -> Dict[str, Any]:
    root = safe_resolve_root(source_dir)
    forbid = forbid_paths or []
    accepted: List[Dict[str, Any]] = []
    rejected: List[Dict[str, Any]] = []
    diffs: List[str] = []
    syntax_ok = True

    for idx, edit in enumerate((edits or [])[:32]):
        raw_path = str(edit.get("path") or "")
        rel = norm_rel(raw_path)
        if not rel:
            rejected.append({"index": idx, "path": raw_path, "reason": "EMPTY_PATH", "evidenceLevel": EVIDENCE_VERIFIED})
            continue
        if _PROTECTED_RE.match(rel):
            rejected.append({"index": idx, "path": rel, "reason": "PROTECTED_FILE", "evidenceLevel": EVIDENCE_VERIFIED})
            continue
        if any(_matches_glob(rel, p) for p in forbid):
            rejected.append({"index": idx, "path": rel, "reason": "FORBIDDEN_BY_SCOPE", "evidenceLevel": EVIDENCE_VERIFIED})
            continue
        abs_path = safe_resolve_child(root, raw_path)
        if abs_path is None:
            rejected.append({"index": idx, "path": raw_path, "reason": "PATH_ESCAPE", "evidenceLevel": EVIDENCE_VERIFIED})
            continue

        cur = read_text_safe(abs_path) if abs_path.exists() else ""
        has_search = isinstance(edit.get("search"), str) and isinstance(edit.get("replace"), str)
        has_content = isinstance(edit.get("content"), str)
        nxt: Optional[str] = None
        mode = "full"

        if has_search:
            mode = "search_replace"
            if not abs_path.exists():
                rejected.append({"index": idx, "path": rel, "reason": "MISSING_FOR_SEARCH", "evidenceLevel": EVIDENCE_VERIFIED})
                continue
            search = edit["search"]
            replace = edit["replace"]
            count = cur.count(search)
            if count == 0:
                rejected.append({"index": idx, "path": rel, "reason": "SEARCH_NOT_FOUND", "evidenceLevel": EVIDENCE_VERIFIED})
                continue
            if count > 1 and not edit.get("replaceAll"):
                rejected.append({"index": idx, "path": rel, "reason": "AMBIGUOUS_SEARCH_MATCH", "matchCount": count, "evidenceLevel": EVIDENCE_VERIFIED})
                continue
            nxt = cur.replace(search, replace) if edit.get("replaceAll") else cur.replace(search, replace, 1)
        elif has_content:
            nxt = edit["content"]
        else:
            rejected.append({"index": idx, "path": rel, "reason": "EMPTY_EDIT", "evidenceLevel": EVIDENCE_VERIFIED})
            continue

        # Post-patch syntax sanity check (read-only)
        lang = detect_language(rel)
        syntax_warn: Optional[str] = None
        if lang == "python":
            try:
                ast.parse(nxt, filename=rel)
            except SyntaxError as exc:
                syntax_ok = False
                rejected.append({"index": idx, "path": rel, "reason": "PYTHON_SYNTAX_ERROR", "detail": f"line {exc.lineno}: {exc.msg}", "evidenceLevel": EVIDENCE_VERIFIED})
                continue
        elif lang == "json":
            try:
                json.loads(nxt)
            except ValueError as exc:
                syntax_ok = False
                rejected.append({"index": idx, "path": rel, "reason": "JSON_SYNTAX_ERROR", "detail": str(exc), "evidenceLevel": EVIDENCE_VERIFIED})
                continue
        elif lang in {"javascript", "typescript"}:
            brk = _check_js_brackets(strip_js_comments(nxt))
            if brk:
                syntax_warn = f"line {brk[0]}: {brk[1]}"

        udiff = "".join(difflib.unified_diff(
            cur.splitlines(keepends=True),
            nxt.splitlines(keepends=True),
            fromfile=f"a/{rel}",
            tofile=f"b/{rel}",
            n=2,
        ))
        if len(diffs) < 12 and udiff:
            diffs.append(udiff[:2000])

        accepted.append({
            "index": idx,
            "path": rel,
            "mode": mode,
            "linesAdded": sum(1 for l in udiff.splitlines() if l.startswith("+") and not l.startswith("+++")),
            "linesRemoved": sum(1 for l in udiff.splitlines() if l.startswith("-") and not l.startswith("---")),
            "syntaxWarning": syntax_warn,
            "evidenceLevel": EVIDENCE_VERIFIED if not syntax_warn else EVIDENCE_INFERRED,
        })

    return {
        "ok": len(rejected) == 0 and syntax_ok,
        "readOnly": True,
        "syntaxVerified": syntax_ok,
        "accepted": accepted,
        "rejected": rejected,
        "diffPreview": "\n".join(diffs)[:8000],
        "evidenceLevel": EVIDENCE_VERIFIED,
    }
