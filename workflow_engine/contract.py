"""
Universal JSON Task Contract (v1.0) & DAG validation.

Every task across planning, dispatch, execution, model switching, checkpointing,
and verification uses one canonical schema:
  {
    "task_id": str,
    "objective": str,
    "action": "analyze|plan|read|edit|create|test|verify|fix|command|custom",
    "inputs": dict,
    "outputs": dict | list,
    "dependencies": list[str],
    "execution_constraints": dict,
    "verification_criteria": list[str | dict],
    "status": "DONE|NOT_DONE|FAILED|BLOCKED|NOT_TESTED",
    "evidence": dict | None,
    "error": dict | None
  }
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

CONTRACT_SCHEMA_VERSION = "1.0"

CANONICAL_STATUSES = frozenset({
    "DONE",
    "NOT_DONE",
    "FAILED",
    "BLOCKED",
    "NOT_TESTED",
})

# Internal sub-statuses mapped to/from MissionStore & JobQueue without losing strictness
INTERNAL_TO_CANONICAL = {
    "DONE": "DONE",
    "PASSED": "DONE",
    "COMPLETED": "DONE",
    "SKIPPED": "DONE",
    "NOT_DONE": "NOT_DONE",
    "PENDING": "NOT_DONE",
    "READY": "NOT_DONE",
    "RUNNING": "NOT_DONE",
    "PAUSED": "NOT_DONE",
    "QUEUED": "NOT_DONE",
    "ACTIVE": "NOT_DONE",
    "FAILED": "FAILED",
    "ABORTED": "FAILED",
    "BLOCKED": "BLOCKED",
    "NOT_TESTED": "NOT_TESTED",
    "COMPLETED_UNVERIFIED": "NOT_TESTED",
}

VALID_ACTIONS = frozenset({
    "analyze",
    "plan",
    "read",
    "edit",
    "create",
    "test",
    "verify",
    "fix",
    "command",
    "custom",
})

_MISSION_KIND_TO_ACTION = {
    "verify": "verify",
    "test": "test",
    "repair": "fix",
    "micro_fix": "fix",
    "fix": "fix",
    "analyze": "analyze",
    "recon": "analyze",
    "plan": "plan",
    "create": "create",
    "build": "create",
    "code": "edit",
    "edit": "edit",
}

_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_.:-]{1,120}$")


def normalize_status(raw: Any, default: str = "NOT_DONE") -> str:
    if raw is None:
        return default
    s = str(raw).strip().upper()
    return INTERNAL_TO_CANONICAL.get(s, default if s not in CANONICAL_STATUSES else s)


def _norm_str_list(val: Any, limit: int = 64) -> List[str]:
    if not isinstance(val, list):
        return []
    out: List[str] = []
    seen = set()
    for item in val:
        s = str(item or "").strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)
            if len(out) >= limit:
                break
    return out


def _coerce_verification_criteria(raw: Any) -> List[Any]:
    if not isinstance(raw, list):
        return []
    out: List[Any] = []
    for item in raw[:32]:
        if isinstance(item, str) and item.strip():
            out.append(item.strip())
        elif isinstance(item, dict):
            desc = str(item.get("description") or item.get("criterion") or item.get("label") or item.get("id") or "").strip()
            if desc:
                out.append({
                    "id": str(item.get("id") or f"vc_{len(out) + 1}"),
                    "check": str(item.get("check") or item.get("type") or "assertion"),
                    "description": desc,
                    **({"required": bool(item.get("required", True))} if "required" in item else {}),
                })
    return out


def normalize_task_contract(raw: Any, index: int = 0) -> Dict[str, Any]:
    """Coerce a Mission task or generic task object into Universal JSON Task Contract v1.0."""
    if not isinstance(raw, dict):
        raise ValueError(f"Task at index {index} must be a dict")

    spec = raw.get("spec") if isinstance(raw.get("spec"), dict) else {}
    task_id = str(raw.get("task_id") or raw.get("id") or f"t{index + 1}").strip()
    objective = str(
        raw.get("objective")
        or raw.get("goal")
        or spec.get("goal")
        or raw.get("title")
        or raw.get("displayGoal")
        or spec.get("displayGoal")
        or ""
    ).strip()

    raw_action = str(raw.get("action") or "").strip().lower()
    if raw_action not in VALID_ACTIONS:
        kind = str(raw.get("kind") or spec.get("kind") or "edit").strip().lower()
        raw_action = _MISSION_KIND_TO_ACTION.get(kind, "edit")

    # Normalize inputs/outputs
    inputs = raw.get("inputs") if isinstance(raw.get("inputs"), dict) else {}
    if not inputs:
        targets = raw.get("targets") or spec.get("targets") or []
        scope = raw.get("scope") or spec.get("scope") or {}
        reads = raw.get("reads") or spec.get("reads") or []
        writes = raw.get("writes") or spec.get("writes") or []
        inputs = {
            "targets": targets if isinstance(targets, list) else [],
            "reads": _norm_str_list(reads),
            "writes": _norm_str_list(writes),
            "allowed_paths": _norm_str_list(scope.get("allowedPaths") if isinstance(scope, dict) else []),
            "forbidden_paths": _norm_str_list(scope.get("forbiddenPaths") if isinstance(scope, dict) else []),
            **({"hint": str(spec.get("hint"))} if spec.get("hint") else {}),
            **({"root_cause_ref": raw.get("root_cause_ref") or spec.get("rootCauseRef")} if (raw.get("root_cause_ref") or spec.get("rootCauseRef")) else {}),
        }

    outputs = raw.get("outputs")
    if not isinstance(outputs, (dict, list)):
        res = raw.get("result") if isinstance(raw.get("result"), dict) else {}
        outputs = {
            "files_changed": _norm_str_list(res.get("filesChanged")),
            "summary": str(res.get("summary") or "")[:1000],
        }

    dependencies = _norm_str_list(raw.get("dependencies") if isinstance(raw.get("dependencies"), list) else raw.get("dependsOn"))

    raw_constraints = raw.get("execution_constraints") if isinstance(raw.get("execution_constraints"), dict) else {}
    scope = raw.get("scope") if isinstance(raw.get("scope"), dict) else (spec.get("scope") if isinstance(spec.get("scope"), dict) else {})
    targets_list = raw.get("targets") if isinstance(raw.get("targets"), list) else (spec.get("targets") if isinstance(spec.get("targets"), list) else [])
    target_paths = []
    for t in targets_list:
        if isinstance(t, str) and t.strip():
            target_paths.append(t.strip().lstrip("./"))
        elif isinstance(t, dict) and str(t.get("path") or t.get("file") or "").strip():
            target_paths.append(str(t.get("path") or t.get("file")).strip().lstrip("./"))

    write_paths = _norm_str_list(
        raw_constraints.get("write_paths")
        or raw.get("writes")
        or spec.get("writes")
        or target_paths
    )
    read_paths = _norm_str_list(
        raw_constraints.get("read_paths")
        or raw.get("reads")
        or spec.get("reads")
    )
    exclusive_paths = _norm_str_list(
        raw_constraints.get("exclusive_paths")
        or (scope.get("allowedPaths") if isinstance(scope, dict) and raw_action in {"edit", "create", "fix"} else [])
    )

    raw_task_conc = raw_constraints.get("max_concurrency")
    task_max_concurrency = max(1, min(8, int(raw_task_conc))) if raw_task_conc is not None else None
    execution_constraints = {
        "max_concurrency": task_max_concurrency,
        "timeout_ms": max(1000, int(raw_constraints.get("timeout_ms", 120000) or 120000)),
        "max_retries": max(0, min(5, int(raw_constraints.get("max_retries", 2) or 2))),
        "allow_parallel": bool(raw_constraints.get("allow_parallel", raw_action not in {"verify", "test"})),
        "requires_approval": bool(raw_constraints.get("requires_approval", str(raw.get("risk") or "low").lower() == "high")),
        "write_paths": write_paths,
        "read_paths": read_paths,
        "exclusive_paths": exclusive_paths,
        "risk": str(raw.get("risk") or raw_constraints.get("risk") or "low").lower(),
    }

    criteria = _coerce_verification_criteria(
        raw.get("verification_criteria")
        or raw.get("acceptance")
        or spec.get("acceptance")
    )

    raw_status = raw.get("status")
    status = normalize_status(raw_status, default="NOT_DONE")
    runtime_status = str(raw.get("runtime_status") or raw_status or "pending").strip().lower()

    evidence = raw.get("evidence")
    if evidence is None and isinstance(raw.get("result"), dict):
        res = raw["result"]
        checks = res.get("checks") if isinstance(res.get("checks"), list) else []
        passed_checks = [
            str(c.get("name") or c.get("id") or "check")
            for c in checks
            if isinstance(c, dict) and c.get("pass") is True and not c.get("skipped")
        ]
        failed_checks = [
            str(c.get("name") or c.get("id") or "check")
            for c in checks
            if isinstance(c, dict) and c.get("pass") is False and not c.get("skipped")
        ]
        if checks or res.get("filesChanged") or res.get("evidence") or res.get("unverified") is not None:
            evidence = {
                "verified": bool(passed_checks) and not failed_checks and not res.get("unverified"),
                "checks_passed": passed_checks,
                "checks_failed": failed_checks,
                "files_changed": _norm_str_list(res.get("filesChanged")),
                "summary": str(res.get("summary") or "")[:1000],
                "unverified": bool(res.get("unverified")),
                "no_change": bool(res.get("noChange") or res.get("alreadySatisfied")),
            }

    error = raw.get("error")
    if error is None and isinstance(raw.get("result"), dict):
        errs = raw["result"].get("errors")
        if isinstance(errs, list) and errs:
            first = errs[0]
            if isinstance(first, dict):
                error = {
                    "code": str(first.get("code") or "TASK_ERROR"),
                    "message": str(first.get("message") or raw["result"].get("summary") or "Task error")[:600],
                    "retryable": bool(first.get("retryable", True)),
                }
            else:
                error = {"code": "TASK_ERROR", "message": str(first)[:600], "retryable": True}

    contract = {
        "schema_version": CONTRACT_SCHEMA_VERSION,
        "task_id": task_id,
        "objective": objective,
        "action": raw_action,
        "inputs": inputs,
        "outputs": outputs,
        "dependencies": dependencies,
        "execution_constraints": execution_constraints,
        "verification_criteria": criteria,
        "status": status,
        "runtime_status": runtime_status,
        "evidence": evidence if isinstance(evidence, dict) else None,
        "error": error if isinstance(error, dict) else None,
        "attempts": max(0, int(raw.get("attempts") or 0)),
    }
    if raw.get("title"):
        contract["title"] = str(raw["title"]).strip()[:240]
    if raw.get("blocked_by") or raw.get("blockedBy"):
        contract["blocked_by"] = _norm_str_list(raw.get("blocked_by") or raw.get("blockedBy"))
    if raw.get("assigned_model") or raw.get("assignedModel"):
        contract["assigned_model"] = raw.get("assigned_model") or raw.get("assignedModel")
    return contract


def validate_task_contract(task: Any) -> Tuple[bool, List[str]]:
    errors: List[str] = []
    if not isinstance(task, dict):
        return False, ["Task contract must be an object"]

    tid = str(task.get("task_id") or "").strip()
    if not tid or not _SAFE_ID_RE.match(tid):
        errors.append(f"Invalid or missing task_id: {tid!r}")

    obj = str(task.get("objective") or "").strip()
    if not obj:
        errors.append(f"Task {tid or '?'} requires non-empty objective")

    action = str(task.get("action") or "").strip().lower()
    if action not in VALID_ACTIONS:
        errors.append(f"Task {tid or '?'} has invalid action: {action!r}")

    if not isinstance(task.get("inputs"), dict):
        errors.append(f"Task {tid or '?'} requires dict inputs")

    if not isinstance(task.get("outputs"), (dict, list)):
        errors.append(f"Task {tid or '?'} requires dict or list outputs")

    deps = task.get("dependencies")
    if not isinstance(deps, list):
        errors.append(f"Task {tid or '?'} requires list dependencies")
    elif tid and tid in [str(d).strip() for d in deps]:
        errors.append(f"Task {tid} cannot depend on itself")

    constraints = task.get("execution_constraints")
    if not isinstance(constraints, dict):
        errors.append(f"Task {tid or '?'} requires dict execution_constraints")

    vc = task.get("verification_criteria")
    if not isinstance(vc, list) or len(vc) == 0:
        errors.append(f"Task {tid or '?'} requires non-empty verification_criteria")

    status = str(task.get("status") or "").strip().upper()
    if status not in CANONICAL_STATUSES:
        errors.append(f"Task {tid or '?'} has invalid status {status!r}; allowed: {sorted(CANONICAL_STATUSES)}")

    return len(errors) == 0, errors


def detect_dependency_issues(tasks: List[Dict[str, Any]], external_ids: Optional[set] = None) -> Dict[str, Any]:
    by_id = {str(t.get("task_id")): t for t in tasks if t.get("task_id")}
    ext = set(external_ids or set())
    invalid_deps: List[Dict[str, str]] = []
    for t in tasks:
        tid = str(t.get("task_id") or "")
        for dep in t.get("dependencies") or []:
            d = str(dep).strip()
            if not d:
                continue
            if d == tid:
                invalid_deps.append({"task_id": tid, "dependency": d, "reason": "self_dependency"})
            elif d not in by_id and d not in ext:
                invalid_deps.append({"task_id": tid, "dependency": d, "reason": "missing_dependency"})

    # DFS cycle detection returning exact loop chain
    state: Dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=visited
    stack: List[str] = []
    cycles: List[List[str]] = []

    def dfs(node_id: str) -> None:
        state[node_id] = 1
        stack.append(node_id)
        for dep in by_id[node_id].get("dependencies") or []:
            d = str(dep).strip()
            if d not in by_id:
                continue
            st = state.get(d, 0)
            if st == 1:
                idx = stack.index(d)
                cycles.append(stack[idx:] + [d])
            elif st == 0:
                dfs(d)
        stack.pop()
        state[node_id] = 2

    for tid in by_id:
        if state.get(tid, 0) == 0:
            dfs(tid)

    return {
        "ok": len(invalid_deps) == 0 and len(cycles) == 0,
        "invalid_dependencies": invalid_deps,
        "cycles": cycles,
    }


def normalize_mission_to_workflow(raw: Any) -> Dict[str, Any]:
    """Normalize either a raw Mission dict or a Universal Workflow dict into Workflow Contract v1.0."""
    if not isinstance(raw, dict):
        raise ValueError("Workflow payload must be an object")

    raw_tasks = raw.get("tasks") if isinstance(raw.get("tasks"), list) else []
    tasks = [normalize_task_contract(t, index=i) for i, t in enumerate(raw_tasks)]

    budget = raw.get("budget") if isinstance(raw.get("budget"), dict) else {}
    max_concurrency = raw.get("max_concurrency") or budget.get("maxConcurrency") or budget.get("max_concurrency") or 1
    try:
        max_concurrency = max(1, min(8, int(max_concurrency)))
    except Exception:
        max_concurrency = 1

    panel_model = raw.get("panelModel") or raw.get("model") or raw.get("current_model")
    workflow_id = str(raw.get("workflow_id") or raw.get("id") or raw.get("missionId") or "wf_default").strip()
    project_id = str(raw.get("project_id") or raw.get("projectId") or "_general").strip()

    return {
        "schema_version": CONTRACT_SCHEMA_VERSION,
        "workflow_id": workflow_id,
        "project_id": project_id,
        "plan_version": int(raw.get("plan_version") or raw.get("planVersion") or 1),
        "goal": str(raw.get("goal") or raw.get("title") or "").strip(),
        "language": str(raw.get("language") or "English").strip(),
        "max_concurrency": max_concurrency,
        "current_model": panel_model,
        "root_cause_report": raw.get("root_cause_report") or raw.get("rootCauseReport") or None,
        "tasks": tasks,
        "metadata": raw.get("metadata") if isinstance(raw.get("metadata"), dict) else {},
    }


def validate_workflow_contract(raw_workflow: Any, external_ids: Optional[set] = None) -> Dict[str, Any]:
    try:
        wf = normalize_mission_to_workflow(raw_workflow)
    except Exception as exc:
        return {"ok": False, "errors": [str(exc)], "workflow": None}

    errors: List[str] = []
    if not wf["tasks"]:
        errors.append("Workflow must contain at least one task")

    seen_ids = set()
    for t in wf["tasks"]:
        tid = t["task_id"]
        if tid in seen_ids:
            errors.append(f"Duplicate task_id: {tid}")
        seen_ids.add(tid)
        ok_t, errs_t = validate_task_contract(t)
        if not ok_t:
            errors.extend(errs_t)

    dep_check = detect_dependency_issues(wf["tasks"], external_ids=external_ids)
    for inv in dep_check["invalid_dependencies"]:
        errors.append(f"Task {inv['task_id']} {inv['reason']}: {inv['dependency']}")
    for cyc in dep_check["cycles"]:
        errors.append(f"Dependency cycle detected: {' -> '.join(cyc)}")

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "invalid_dependencies": dep_check["invalid_dependencies"],
        "cycles": dep_check["cycles"],
        "workflow": wf,
    }
