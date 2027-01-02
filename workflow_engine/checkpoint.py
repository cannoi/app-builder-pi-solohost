"""
Atomic Workflow Checkpointing, Crash Recovery & Model-Switch Handoff.

Guarantees:
  - Atomic save (temp file + flush + fsync + os.replace)
  - Project-scoped isolation
  - Crash recovery transitions interrupted `running` tasks back to `NOT_DONE` (ready)
    while NEVER re-running `DONE` tasks.
  - Model switching mid-mission (e.g., Gemini -> DeepSeek or vice versa) generates
    a compact, provider-agnostic JSON handoff digest from recorded system evidence.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from .contract import normalize_mission_to_workflow

_SAFE_KEY_RE = re.compile(r"[^a-zA-Z0-9_.-]")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _safe_id(raw: Any) -> str:
    s = _SAFE_KEY_RE.sub("_", str(raw or "default").strip())
    return s[:120] or "default"


def _checkpoint_path(checkpoint_dir: str, workflow_id: str) -> Path:
    root = Path(checkpoint_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    return root / f"{_safe_id(workflow_id)}.checkpoint.json"


def build_handoff_digest(workflow: Dict[str, Any], next_model: Any = None, prev_model: Any = None) -> Dict[str, Any]:
    wf = normalize_mission_to_workflow(workflow)
    done_tasks = []
    pending_tasks = []
    blocked_or_failed = []
    modified_files: List[str] = []
    seen_files = set()

    for t in wf["tasks"]:
        ev = t.get("evidence") if isinstance(t.get("evidence"), dict) else {}
        out = t.get("outputs") if isinstance(t.get("outputs"), dict) else {}
        for f in (ev.get("files_changed") or out.get("files_changed") or []):
            fs = str(f).strip()
            if fs and fs not in seen_files:
                seen_files.add(fs)
                modified_files.append(fs)
        item = {
            "task_id": t["task_id"],
            "title": t.get("title") or t["objective"][:100],
            "status": t["status"],
        }
        if t["status"] == "DONE":
            item["summary"] = str(ev.get("summary") or out.get("summary") or "")[:240]
            done_tasks.append(item)
        elif t["status"] in ("FAILED", "BLOCKED"):
            item["error"] = (t.get("error") or {}).get("message", "")[:240]
            blocked_or_failed.append(item)
        else:
            item["dependencies"] = t.get("dependencies") or []
            pending_tasks.append(item)

    return {
        "schema_version": wf["schema_version"],
        "workflow_id": wf["workflow_id"],
        "project_id": wf["project_id"],
        "plan_version": wf["plan_version"],
        "goal": wf["goal"][:600],
        "previous_model": prev_model,
        "next_model": next_model or wf.get("current_model"),
        "done_tasks": done_tasks[-16:],
        "pending_tasks": pending_tasks[:24],
        "blocked_or_failed": blocked_or_failed[:12],
        "modified_files": modified_files[:40],
        "generated_at": _now_iso(),
    }


def save_checkpoint(
    checkpoint_dir: str,
    workflow: Dict[str, Any],
    context: Optional[Dict[str, Any]] = None,
    model_switch: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    wf = normalize_mission_to_workflow(workflow)
    target = _checkpoint_path(checkpoint_dir, wf["workflow_id"])

    existing = load_checkpoint(checkpoint_dir, wf["workflow_id"])
    history: List[Dict[str, Any]] = []
    if existing.get("ok") and isinstance(existing.get("checkpoint", {}).get("model_history"), list):
        history = list(existing["checkpoint"]["model_history"])

    if model_switch and isinstance(model_switch, dict):
        history.append({
            "from": model_switch.get("from"),
            "to": model_switch.get("to"),
            "reason": str(model_switch.get("reason") or "user_or_fallback_switch")[:200],
            "at": _now_iso(),
        })
        if model_switch.get("to"):
            wf["current_model"] = model_switch["to"]

    handoff = build_handoff_digest(wf, next_model=wf.get("current_model"))
    payload = {
        "schema_version": wf["schema_version"],
        "workflow_id": wf["workflow_id"],
        "project_id": wf["project_id"],
        "saved_at": _now_iso(),
        "workflow": wf,
        "context": context if isinstance(context, dict) else (existing.get("checkpoint", {}).get("context") if existing.get("ok") else {}),
        "model_history": history[-20:],
        "handoff_digest": handoff,
    }

    encoded = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".wf_ckpt_", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fp:
            fp.write(encoded)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp_name, target)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise

    return {
        "ok": True,
        "path": str(target),
        "workflow_id": wf["workflow_id"],
        "saved_at": payload["saved_at"],
        "done_count": len(handoff["done_tasks"]),
        "pending_count": len(handoff["pending_tasks"]),
    }


def load_checkpoint(checkpoint_dir: str, workflow_id: str, expected_project_id: Optional[str] = None) -> Dict[str, Any]:
    target = _checkpoint_path(checkpoint_dir, workflow_id)
    if not target.is_file():
        return {"ok": False, "found": False, "error": "CHECKPOINT_NOT_FOUND"}
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except Exception as exc:
        return {"ok": False, "found": True, "error": f"CHECKPOINT_CORRUPT: {exc}"}

    if expected_project_id and raw.get("project_id") and raw.get("project_id") != expected_project_id:
        return {"ok": False, "found": True, "error": "PROJECT_ISOLATION_MISMATCH"}

    return {"ok": True, "found": True, "checkpoint": raw}


def prepare_resume(
    checkpoint_or_workflow: Dict[str, Any],
    new_model: Any = None,
    reset_failed: bool = False,
) -> Dict[str, Any]:
    """
    Prepare a crashed/paused/model-switched workflow for clean resume:
      - Keeps every DONE task untouched (`skip_task_ids`)
      - Resets orphaned `running` / `paused` runtime states cleanly back to `ready`
      - Records model switch if `new_model` differs from `current_model`
      - Produces fresh `handoff_digest`
    """
    if "workflow" in checkpoint_or_workflow and isinstance(checkpoint_or_workflow["workflow"], dict):
        wf = normalize_mission_to_workflow(checkpoint_or_workflow["workflow"])
    else:
        wf = normalize_mission_to_workflow(checkpoint_or_workflow)

    prev_model = wf.get("current_model")
    switched = bool(new_model and new_model != prev_model)
    if new_model:
        wf["current_model"] = new_model

    skip_done_ids: List[str] = []
    resumed_ids: List[str] = []

    for t in wf["tasks"]:
        if t["status"] == "DONE":
            skip_done_ids.append(t["task_id"])
            t["runtime_status"] = "passed"
            continue
        if reset_failed and t["status"] in ("FAILED", "BLOCKED"):
            t["status"] = "NOT_DONE"
            t["runtime_status"] = "ready"
            t["error"] = None
            t.pop("blocked_by", None)
            resumed_ids.append(t["task_id"])
        elif t.get("runtime_status") in ("running", "paused", "queued"):
            t["runtime_status"] = "ready"
            t["status"] = "NOT_DONE"
            resumed_ids.append(t["task_id"])
        elif t["status"] in ("NOT_DONE", "NOT_TESTED"):
            resumed_ids.append(t["task_id"])

    handoff = build_handoff_digest(wf, next_model=wf.get("current_model"), prev_model=prev_model)
    return {
        "ok": True,
        "workflow": wf,
        "skip_done_ids": skip_done_ids,
        "resume_candidate_ids": resumed_ids,
        "model_switched": switched,
        "previous_model": prev_model,
        "current_model": wf.get("current_model"),
        "handoff_digest": handoff,
    }
