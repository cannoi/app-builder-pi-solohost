"""CLI entrypoint for App Builder Python Engineering Intelligence Engine (v1.53.0).

Usage:
  echo '{"sourceDir": ".", "cacheDir": "/tmp/paf-py-intel"}' | python3 -m engineering_engine --cmd project_map
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from typing import Any, Dict

from . import ENGINE_NAME, ENGINE_VERSION, EVIDENCE_UNKNOWN, SCHEMA_VERSION
from .b1_ast_map import build_project_map
from .b2_graph_trace import analyze_graph_and_trace
from .b3_root_cause import analyze_root_cause
from .b4_backend_contract import verify_backend_contract
from .b5_diagnostics import run_static_diagnostics
from .b6_security import scan_security
from .b7_patch_validate import validate_patch


def _peak_rss_kb() -> int:
    try:
        import resource
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        # Linux reports KB; macOS reports bytes
        if sys.platform == "darwin":
            return int(rss // 1024)
        return int(rss)
    except Exception:
        return 0


def _dispatch(cmd: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    source_dir = str(payload.get("sourceDir") or "")
    cache_dir = payload.get("cacheDir")
    max_files = int(payload.get("maxFiles") or 400)

    if cmd == "health":
        return {
            "engine": ENGINE_NAME,
            "engineVersion": ENGINE_VERSION,
            "schemaVersion": SCHEMA_VERSION,
            "pythonVersion": sys.version.split()[0],
            "capabilities": [
                "project_map", "graph_trace", "static_diagnostics",
                "root_cause", "security_scan", "backend_contract", "validate_patch",
            ],
            "evidenceLevel": "VERIFIED",
        }
    if cmd == "project_map":
        return build_project_map(
            source_dir,
            cache_dir=cache_dir,
            max_files=max_files,
            changed_files=payload.get("changedFiles"),
            include_files_detail=bool(payload.get("includeFilesDetail", False)),
        )
    if cmd == "graph_trace":
        return analyze_graph_and_trace(
            source_dir,
            cache_dir=cache_dir,
            symbol=payload.get("symbol"),
            entry=payload.get("entry"),
            changed_files=payload.get("changedFiles"),
            max_files=max_files,
        )
    if cmd == "static_diagnostics":
        return run_static_diagnostics(
            source_dir,
            checks=payload.get("checks"),
            files_filter=payload.get("files"),
            max_files=max_files,
        )
    if cmd == "root_cause":
        return analyze_root_cause(
            source_dir,
            cache_dir=cache_dir,
            user_requirement=str(payload.get("userRequirement") or ""),
            logs=str(payload.get("logs") or ""),
            http_failures=payload.get("httpFailures"),
            max_files=max_files,
        )
    if cmd == "security_scan":
        return scan_security(source_dir, max_files=max_files)
    if cmd == "backend_contract":
        return verify_backend_contract(
            source_dir,
            cache_dir=cache_dir,
            base_url=payload.get("baseUrl"),
            max_files=max_files,
        )
    if cmd == "validate_patch":
        return validate_patch(
            source_dir,
            edits=payload.get("edits") or [],
            forbid_paths=payload.get("forbidPaths") or [],
        )
    raise ValueError(f"UNKNOWN_COMMAND: {cmd}")


def _handle_request(cmd: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    t0 = time.monotonic()
    try:
        if not isinstance(payload, dict):
            raise ValueError("INVALID_PAYLOAD: expected JSON object")
        req_version = payload.get("schemaVersion")
        if req_version and req_version != SCHEMA_VERSION:
            raise ValueError(f"SCHEMA_VERSION_MISMATCH: expected {SCHEMA_VERSION}, got {req_version}")

        data = _dispatch(cmd, payload)
        return {
            "ok": True,
            "schemaVersion": SCHEMA_VERSION,
            "engineVersion": ENGINE_VERSION,
            "command": cmd,
            "durationMs": round((time.monotonic() - t0) * 1000, 2),
            "pythonPeakRssKb": _peak_rss_kb(),
            "evidenceLevel": data.get("evidenceLevel", EVIDENCE_UNKNOWN),
            "data": data,
            "error": None,
        }
    except Exception as exc:
        err_msg = str(exc)
        code = err_msg.split(":", 1)[0].strip() if ":" in err_msg else "ENGINE_ERROR"
        return {
            "ok": False,
            "schemaVersion": SCHEMA_VERSION,
            "engineVersion": ENGINE_VERSION,
            "command": cmd,
            "durationMs": round((time.monotonic() - t0) * 1000, 2),
            "pythonPeakRssKb": _peak_rss_kb(),
            "evidenceLevel": EVIDENCE_UNKNOWN,
            "data": None,
            "error": {"code": code, "message": err_msg[:400]},
        }


def _worker_loop() -> int:
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        req_id = None
        try:
            msg = json.loads(raw)
            if not isinstance(msg, dict):
                raise ValueError("INVALID_PAYLOAD: expected JSON object")
            req_id = msg.get("id")
            cmd = str(msg.get("cmd") or "")
            payload = msg.get("payload") if isinstance(msg.get("payload"), dict) else {}
            resp = _handle_request(cmd, payload)
        except Exception as exc:
            resp = {
                "ok": False,
                "schemaVersion": SCHEMA_VERSION,
                "engineVersion": ENGINE_VERSION,
                "command": "",
                "durationMs": 0,
                "pythonPeakRssKb": _peak_rss_kb(),
                "evidenceLevel": EVIDENCE_UNKNOWN,
                "data": None,
                "error": {"code": "INVALID_MESSAGE", "message": str(exc)[:400]},
            }
        resp["id"] = req_id
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="App Builder Python Engineering Intelligence Engine")
    parser.add_argument("--cmd", default="", help="Command name")
    parser.add_argument("--worker", action="store_true", help="Run persistent NDJSON worker loop on stdin/stdout")
    args = parser.parse_args()

    if args.worker:
        return _worker_loop()
    if not args.cmd:
        parser.error("--cmd or --worker is required")

    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except Exception as exc:
        envelope = {
            "ok": False,
            "schemaVersion": SCHEMA_VERSION,
            "engineVersion": ENGINE_VERSION,
            "command": args.cmd,
            "durationMs": 0,
            "pythonPeakRssKb": _peak_rss_kb(),
            "evidenceLevel": EVIDENCE_UNKNOWN,
            "data": None,
            "error": {"code": "INVALID_JSON", "message": str(exc)[:400]},
        }
        sys.stdout.write(json.dumps(envelope, ensure_ascii=False))
        return 1

    envelope = _handle_request(args.cmd, payload)
    sys.stdout.write(json.dumps(envelope, ensure_ascii=False))
    return 0 if envelope.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())

