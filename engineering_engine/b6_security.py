"""B6: Security & Secret/SSRF/Injection Policy Scanner.

Non-bypassable static security analysis complementary to Node.js `src/security/scanner.js`.
Preserves exact public-vs-secret semantics:
- Docs/examples/placeholders/public Hub IDs/URLs do NOT block operation.
- Real API keys (AIza..., sk-..., ghp_...), private keys, `.env`, operational `docker.sock`,
  and `privileged: true` DO block public release (`BLOCK_PUBLIC_RELEASE`).
- Adds taint-light AST/lexical checks for SQL string interpolation, SSRF, path traversal,
  dynamic exec, innerHTML injection, and wildcard CORS with credentials.
"""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import EVIDENCE_INFERRED, EVIDENCE_VERIFIED
from .common import line_of_index, read_text_safe, safe_resolve_root, strip_js_comments, walk_project_files

_RE_REAL_SECRET_PATTERNS = [
    ("GOOGLE_API_KEY", re.compile(r"\bAIza[0-9A-Za-z\-_]{32,45}\b")),
    ("OPENAI_KEY", re.compile(r"\bsk-(?:proj-)?[0-9A-Za-z\-_]{24,}\b")),
    ("GITHUB_TOKEN", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{30,}\b")),
    ("PRIVATE_KEY_BLOCK", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----")),
]

_RE_PLACEHOLDER_HINT = re.compile(
    r"(?:your[_-]?key|example|placeholder|dummy|fake|test[_-]?key|sample|xxxx|<[^>]+>|\$\{)",
    re.IGNORECASE,
)
_RE_TEST_PATH = re.compile(r"(?:^|/)(?:tests?|__tests__|fixtures?|docs?)/|\.(?:test|spec)\.|example|sample|template", re.IGNORECASE)
_RE_SQL_INTERPOLATION = re.compile(
    r"""\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`'";\n]{0,120}\$\{[^}]+\}""",
    re.IGNORECASE,
)
_RE_UNSAFE_INNERHTML = re.compile(r"""\.innerHTML\s*=\s*(?!['"`]\s*['"`])(?!escapeHtml)[^;\n]{0,120}\$\{""")
_RE_PATH_TRAVERSAL = re.compile(r"""path\.(?:join|resolve)\s*\([^)\n]*req\.(?:query|params|body)\.""")
_RE_SSRF_FETCH = re.compile(r"""\bfetch\s*\(\s*req\.(?:query|params|body)\.""")
_RE_CORS_WILDCARD_CRED = re.compile(r"""Access-Control-Allow-Origin['"`]\s*,\s*['"`]\*['"`][\s\S]{0,240}Access-Control-Allow-Credentials['"`]\s*,\s*['"`]true['"`]""", re.IGNORECASE)
_RE_DYNAMIC_EXEC = re.compile(r"""\beval\s*\(|\bnew\s+Function\s*\(|\bsubprocess\.(?:Popen|run|call)\([^)]*shell\s*=\s*True""")
_RE_CHILD_EXEC = re.compile(r"""\bchild_process\b[\s\S]{0,400}\bexec\s*\(""")


def _shannon_entropy(s: str) -> float:
    if not s:
        return 0.0
    freq: Dict[str, int] = {}
    for c in s:
        freq[c] = freq.get(c, 0) + 1
    n = len(s)
    return -sum((cnt / n) * math.log2(cnt / n) for cnt in freq.values())


def _mask_token(tok: str) -> str:
    if len(tok) <= 8:
        return "***"
    return tok[:4] + "…" + tok[-4:]


def _has_operational_docker_sock(rel: str, text: str) -> Optional[int]:
    if "docker.sock" not in text:
        return None
    if rel.lower().endswith((".md", ".txt")):
        return None
    lines = text.splitlines()
    for idx, line in enumerate(lines, start=1):
        stripped = line.strip()
        if not stripped or stripped.startswith(("#", "//", "*")):
            continue
        if "docker.sock" not in stripped:
            continue
        if re.search(r"(?:never\s+mount|do\s+not\s+mount|do\s+not\s+use|\bno\s+docker\.sock|without\s+docker\.sock|forbidden)", stripped, re.IGNORECASE):
            if not re.search(r"docker\.sock:", stripped):
                continue
        if rel.lower().endswith((".yml", ".yaml")):
            if re.search(r"docker\.sock|volumes:|binds:", stripped):
                return idx
            continue
        # For code files, only flag socket connections/paths outside regex literals and lint message strings
        if re.search(r"^\s*(?:const|let|var)\s+.*=\s*/|(?:\.test\(|\.match\(|\.replace\()", stripped):
            continue
        if re.search(r"socketPath\s*:\s*['\"][^'\"]*docker\.sock|['\"]/var/run/docker\.sock['\"]", stripped) and not re.search(r"(?:remove|reference|message|detail|title|error|warning|forbidden)", stripped, re.IGNORECASE):
            return idx
    return None


def scan_security(source_dir: str, max_files: int = 500) -> Dict[str, Any]:
    root = safe_resolve_root(source_dir)
    entries, truncated = walk_project_files(root, max_files=max_files, include_data_dir=False, include_env_file=False)
    findings: List[Dict[str, Any]] = []

    for meta in entries:
        rel = meta["path"]
        if rel == ".env" or rel.endswith("/.env"):
            findings.append({
                "id": f"secret-env-file:{rel}",
                "severity": "critical",
                "class": "REAL_SECRET",
                "operationImpact": "BLOCK_PUBLIC_RELEASE",
                "check": "SECRET_SCAN",
                "file": rel,
                "line": 1,
                "title": "Environment secret file is included in the app source.",
                "rootCause": "Runtime .env file committed in project source tree.",
                "fix": "Remove .env from source and keep secrets in SoloHost config.",
                "autoFix": True,
                "evidenceLevel": EVIDENCE_VERIFIED,
            })
            continue

        text = read_text_safe(root / rel)
        if not text:
            continue
        is_doc_or_test = bool(_RE_TEST_PATH.search(rel)) or rel.lower().endswith((".md", ".txt"))

        # 1. Real high-confidence credential patterns
        for kind, rx in _RE_REAL_SECRET_PATTERNS:
            for m in rx.finditer(text):
                tok = m.group(0)
                line_start = text.rfind("\n", 0, m.start()) + 1
                line_end = text.find("\n", m.end())
                line_ctx = text[line_start:len(text) if line_end < 0 else line_end]
                if _RE_PLACEHOLDER_HINT.search(line_ctx):
                    continue
                # Skip low-entropy fake tokens like AIzaAAAA...
                if kind != "PRIVATE_KEY_BLOCK" and _shannon_entropy(tok) < 3.4:
                    continue
                is_block = not is_doc_or_test
                findings.append({
                    "id": f"py-secret:{rel}:{kind}",
                    "severity": "critical" if is_block else "warning",
                    "class": "REAL_SECRET" if is_block else "TEST_CREDENTIAL",
                    "operationImpact": "BLOCK_PUBLIC_RELEASE" if is_block else "CONTINUE_WITH_WARNING",
                    "check": "SECRET_SCAN",
                    "file": rel,
                    "line": line_of_index(text, m.start()),
                    "title": f"Potential {kind} detected ({_mask_token(tok)}).",
                    "rootCause": f"Matched {kind} pattern with high entropy.",
                    "fix": "Move credential to environment/SoloHost secrets and rotate if live.",
                    "autoFix": False,
                    "evidenceLevel": EVIDENCE_VERIFIED,
                })
                break

        # 2. Docker socket & privileged mode
        sock_line = _has_operational_docker_sock(rel, text)
        if sock_line is not None:
            findings.append({
                "id": f"docker-socket:{rel}",
                "severity": "critical",
                "class": "DOCKER_SOCKET",
                "operationImpact": "BLOCK_PUBLIC_RELEASE",
                "check": "DOCKER_CHECK",
                "file": rel,
                "line": sock_line,
                "title": "Docker socket access is present.",
                "rootCause": "Project references /var/run/docker.sock.",
                "fix": "Remove docker.sock mount/reference.",
                "autoFix": True,
                "evidenceLevel": EVIDENCE_VERIFIED,
            })

        if re.search(r"^\s*privileged:\s*true\b", text, re.MULTILINE) and not rel.lower().endswith((".md", ".txt")):
            m = re.search(r"^\s*privileged:\s*true\b", text, re.MULTILINE)
            findings.append({
                "id": f"privileged:{rel}",
                "severity": "critical",
                "class": "PRIVILEGED",
                "operationImpact": "BLOCK_PUBLIC_RELEASE",
                "check": "DOCKER_CHECK",
                "file": rel,
                "line": line_of_index(text, m.start()) if m else 1,
                "title": "Privileged container mode is enabled.",
                "rootCause": "Compose grants privileged host access.",
                "fix": "Remove privileged: true.",
                "autoFix": True,
                "evidenceLevel": EVIDENCE_VERIFIED,
            })

        # 3. Code-level static security checks (skip docs/tests)
        if is_doc_or_test or not rel.lower().endswith((".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".html")):
            continue
        clean = strip_js_comments(text) if not rel.lower().endswith(".py") else text

        checks = [
            (_RE_SQL_INTERPOLATION, "SQL_INJECTION", "SQL query uses template string interpolation.", "Use parameterized SQL placeholders (?) instead of interpolating variables."),
            (_RE_UNSAFE_INNERHTML, "XSS_INNERHTML", "innerHTML assigned with interpolated template literal.", "Escape untrusted values with escapeHtml() or use textContent."),
            (_RE_PATH_TRAVERSAL, "PATH_TRAVERSAL", "path.join/resolve uses direct request input.", "Validate filename and verify resolved path stays inside base directory."),
            (_RE_SSRF_FETCH, "SSRF_RISK", "fetch() called directly with request input URL.", "Validate scheme (http/https) and block private/loopback IP ranges before fetching."),
            (_RE_CORS_WILDCARD_CRED, "CORS_WILDCARD_CREDENTIALS", "CORS wildcard '*' combined with credentials 'true'.", "Restrict Access-Control-Allow-Origin to explicit trusted origins."),
            (_RE_DYNAMIC_EXEC, "DYNAMIC_EXEC", "Dynamic code/shell execution detected.", "Avoid eval, new Function, and shell=True; use explicit allow-listed operations."),
            (_RE_CHILD_EXEC, "CHILD_PROCESS_EXEC", "child_process.exec detected.", "Prefer execFile/spawn with argument arrays and shell: false."),
        ]
        for rx, cid, title, fix in checks:
            m = rx.search(clean)
            if m:
                findings.append({
                    "id": f"py-{cid.lower()}:{rel}",
                    "severity": "warning",
                    "class": cid,
                    "operationImpact": "CONTINUE_WITH_WARNING",
                    "check": cid,
                    "file": rel,
                    "line": line_of_index(clean, m.start()),
                    "title": title,
                    "rootCause": f"Static pattern matched {cid} in {rel}.",
                    "fix": fix,
                    "autoFix": False,
                    "evidenceLevel": EVIDENCE_INFERRED,
                })

    blocking = [f for f in findings if f.get("operationImpact") == "BLOCK_PUBLIC_RELEASE"]
    warnings = [f for f in findings if f.get("severity") == "warning"]
    status = "BLOCK" if blocking else ("WARNING" if warnings else "PASS")
    return {
        "ok": len(blocking) == 0,
        "status": status,
        "critical": len(blocking),
        "warning": len(warnings),
        "truncated": truncated,
        "findings": findings[:80],
        "operationImpact": "BLOCK_PUBLIC_RELEASE" if blocking else "CONTINUE",
        "evidenceLevel": EVIDENCE_VERIFIED,
    }
