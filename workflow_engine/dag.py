"""
DAG Wave Scheduler, File Conflict Guard, Cascade Failure Propagation & Dynamic Replan.

Guarantees:
  - Tasks execute only after ALL dependencies reach DONE.
  - Already-DONE tasks are skipped (never re-executed on resume/replan).
  - Concurrent tasks in a wave never have overlapping write/write, write/read, or
    exclusive_path conflicts.
  - Resource limits (`max_concurrency`) are strictly enforced per wave.
  - When a prerequisite enters FAILED or BLOCKED (retries exhausted), reachable
    downstream dependents automatically transition to BLOCKED with upstream blame,
    without blocking unrelated independent branches.
"""
from __future__ import annotations

import fnmatch
import re
from typing import Any, Dict, List, Set, Tuple

from .contract import (
    detect_dependency_issues,
    normalize_mission_to_workflow,
    normalize_task_contract,
)


def norm_path(p: Any) -> str:
    s = str(p or "").replace("\\", "/").strip()
    while s.startswith("./"):
        s = s[2:]
    return s.lstrip("/").rstrip("/")


def _is_glob(p: str) -> bool:
    return any(ch in p for ch in ("*", "?", "["))


def _match_glob(rel: str, pat: str) -> bool:
    if pat in ("**/*", "**", "*"):
        return True
    if pat == rel:
        return True
    if pat.endswith("/**"):
        prefix = pat[:-3]
        return rel == prefix or rel.startswith(prefix + "/")
    if pat.endswith("/*"):
        prefix = pat[:-2]
        if not rel.startswith(prefix + "/"):
            return False
        rest = rel[len(prefix) + 1:]
        return "/" not in rest
    # Convert ** to match across dirs cleanly
    escaped = re.escape(pat).replace(r"\*\*", ".*").replace(r"\*", "[^/]*").replace(r"\?", ".")
    return bool(re.match(f"^{escaped}$", rel))


def paths_overlap(raw_a: Any, raw_b: Any) -> bool:
    a = norm_path(raw_a)
    b = norm_path(raw_b)
    if not a or not b:
        return False
    if a == b:
        return True
    ga = _is_glob(a)
    gb = _is_glob(b)
    if not ga and not gb:
        return a == b
    if ga and not gb:
        return _match_glob(b, a)
    if not ga and gb:
        return _match_glob(a, b)
    pref_a = re.split(r"[*?\[]", a, maxsplit=1)[0].rstrip("/")
    pref_b = re.split(r"[*?\[]", b, maxsplit=1)[0].rstrip("/")
    if not pref_a or not pref_b:
        return True
    if pref_a == pref_b:
        return True
    if "**" in a and pref_b.startswith(pref_a + "/"):
        return True
    if "**" in b and pref_a.startswith(pref_b + "/"):
        return True
    return fnmatch.fnmatch(a, b) or fnmatch.fnmatch(b, a)


def _task_io(task: Dict[str, Any]) -> Tuple[List[str], List[str]]:
    c = task.get("execution_constraints") if isinstance(task.get("execution_constraints"), dict) else {}
    inp = task.get("inputs") if isinstance(task.get("inputs"), dict) else {}
    writes = [norm_path(p) for p in (c.get("write_paths") or inp.get("writes") or []) if norm_path(p)]
    excl = [norm_path(p) for p in (c.get("exclusive_paths") or []) if norm_path(p)]
    reads = [norm_path(p) for p in (c.get("read_paths") or inp.get("reads") or []) if norm_path(p)]

    # Mutating actions with no declared write paths conflict conservatively
    action = str(task.get("action") or "edit").lower()
    if action in ("edit", "create", "fix") and not writes and not excl:
        writes = ["**/*"]
    elif excl:
        # Add non-wildcard exclusive paths only if no explicit writes given
        if not writes:
            writes = excl
    return writes, reads


def tasks_conflict(task_a: Dict[str, Any], task_b: Dict[str, Any]) -> Tuple[bool, str]:
    c_a = task_a.get("execution_constraints") or {}
    c_b = task_b.get("execution_constraints") or {}
    if not c_a.get("allow_parallel", True) or not c_b.get("allow_parallel", True):
        return True, "allow_parallel_false"

    w_a, r_a = _task_io(task_a)
    w_b, r_b = _task_io(task_b)

    for wa in w_a:
        for wb in w_b:
            if paths_overlap(wa, wb):
                return True, f"write_write:{wa}<->{wb}"
        for rb in r_b:
            if paths_overlap(wa, rb):
                return True, f"write_read:{wa}<->{rb}"
    for wb in w_b:
        for ra in r_a:
            if paths_overlap(wb, ra):
                return True, f"read_write:{ra}<->{wb}"
    return False, ""


def propagate_failures(workflow: Dict[str, Any]) -> Dict[str, Any]:
    """
    Cascade-block all downstream dependents of FAILED or BLOCKED tasks.
    Unrelated branches remain untouched. Already DONE tasks remain untouched.
    """
    wf = normalize_mission_to_workflow(workflow)
    tasks = wf["tasks"]
    by_id = {t["task_id"]: t for t in tasks}

    blocked_upstream: Dict[str, List[str]] = {}
    # Find root failed/blocked tasks
    bad_ids = {t["task_id"] for t in tasks if t["status"] in ("FAILED", "BLOCKED")}

    # Fixed-point propagation through DAG dependencies
    changed = True
    while changed:
        changed = False
        for t in tasks:
            tid = t["task_id"]
            if t["status"] == "DONE":
                continue
            blockers = [d for d in (t.get("dependencies") or []) if d in bad_ids]
            if blockers:
                prev_blockers = set(blocked_upstream.get(tid, []))
                new_blockers = sorted(prev_blockers.union(blockers))
                if tid not in bad_ids or set(new_blockers) != prev_blockers:
                    changed = True
                bad_ids.add(tid)
                blocked_upstream[tid] = new_blockers
                if t["status"] != "FAILED":
                    t["status"] = "BLOCKED"
                    t["runtime_status"] = "blocked"
                    t["blocked_by"] = new_blockers
                    if not t.get("error"):
                        t["error"] = {
                            "code": "UPSTREAM_BLOCKED",
                            "message": f"Blocked by failed/blocked prerequisite task(s): {', '.join(new_blockers)}",
                            "retryable": False,
                        }

    wf["tasks"] = tasks
    return {
        "ok": True,
        "workflow": wf,
        "cascade_blocked_ids": sorted(blocked_upstream.keys()),
        "blocked_reasons": blocked_upstream,
    }


def plan_waves(workflow: Dict[str, Any], max_concurrency: int | None = None) -> Dict[str, Any]:
    wf = normalize_mission_to_workflow(workflow)
    tasks = wf["tasks"]
    dep_check = detect_dependency_issues(tasks)
    if not dep_check["ok"]:
        return {
            "ok": False,
            "error": "INVALID_DEPENDENCY_GRAPH",
            "invalid_dependencies": dep_check["invalid_dependencies"],
            "cycles": dep_check["cycles"],
            "waves": [],
            "conflicts": [],
            "skipped_done": [],
            "blocked": [],
        }

    # Propagate failures before scheduling remaining tasks
    prop = propagate_failures(wf)
    wf = prop["workflow"]
    tasks = wf["tasks"]

    cap = max(1, min(8, int(max_concurrency or wf.get("max_concurrency") or 1)))
    done_ids: Set[str] = {t["task_id"] for t in tasks if t["status"] == "DONE"}
    blocked_ids: Set[str] = {t["task_id"] for t in tasks if t["status"] in ("FAILED", "BLOCKED")}

    remaining = [t for t in tasks if t["status"] not in ("DONE", "FAILED", "BLOCKED")]
    scheduled: Set[str] = set(done_ids)
    waves: List[List[str]] = []
    conflicts: List[Dict[str, Any]] = []

    guard = 0
    while remaining and guard < 128:
        guard += 1
        # Collect tasks whose deps are satisfied by completed or prior-wave tasks
        eligible = [
            t for t in remaining
            if all(d in scheduled for d in (t.get("dependencies") or []))
        ]
        if not eligible:
            break

        wave: List[Dict[str, Any]] = []
        wave_limit = cap
        for cand in eligible:
            raw_cand_limit = (cand.get("execution_constraints") or {}).get("max_concurrency")
            cand_limit = max(1, int(raw_cand_limit)) if raw_cand_limit is not None else cap
            effective_cap = min(wave_limit, cand_limit)
            if len(wave) >= effective_cap:
                continue
            conflict_found = False
            for existing in wave:
                is_conf, reason = tasks_conflict(cand, existing)
                if is_conf:
                    conflict_found = True
                    conflicts.append({
                        "task_a": existing["task_id"],
                        "task_b": cand["task_id"],
                        "reason": reason,
                    })
                    break
            if not conflict_found:
                wave.append(cand)
                wave_limit = effective_cap

        if not wave:
            # Should not happen unless cap < 1; pick first eligible alone
            wave = [eligible[0]]

        wave_ids = [t["task_id"] for t in wave]
        waves.append(wave_ids)
        scheduled.update(wave_ids)
        wave_id_set = set(wave_ids)
        remaining = [t for t in remaining if t["task_id"] not in wave_id_set]

    return {
        "ok": True,
        "waves": waves,
        "conflicts": conflicts,
        "skipped_done": sorted(done_ids),
        "blocked": sorted(blocked_ids),
        "cascade_blocked": prop["cascade_blocked_ids"],
        "unscheduled": [t["task_id"] for t in remaining],
        "max_concurrency": cap,
    }


def schedule_next_batch(
    workflow: Dict[str, Any],
    running_task_ids: List[str] | None = None,
    max_concurrency: int | None = None,
) -> Dict[str, Any]:
    """
    Return the concrete set of tasks safe to start right now, accounting for:
      - currently running tasks and their write/read paths
      - dependency satisfaction (deps all DONE)
      - no high-risk auto-dispatch unless approved
      - remaining concurrency capacity
    """
    wf = normalize_mission_to_workflow(workflow)
    prop = propagate_failures(wf)
    wf = prop["workflow"]
    tasks = wf["tasks"]
    by_id = {t["task_id"]: t for t in tasks}

    dep_check = detect_dependency_issues(tasks)
    if not dep_check["ok"]:
        return {
            "ok": False,
            "error": "INVALID_DEPENDENCY_GRAPH",
            "dispatch": [],
            "blocked": [],
            "conflicts": [],
            "invalid_dependencies": dep_check["invalid_dependencies"],
            "cycles": dep_check["cycles"],
        }

    running_set = set(str(x) for x in (running_task_ids or []))
    for t in tasks:
        if t.get("runtime_status") == "running" and t["task_id"] not in running_set:
            running_set.add(t["task_id"])

    cap = max(1, min(8, int(max_concurrency or wf.get("max_concurrency") or 1)))
    slots = max(0, cap - len(running_set))
    done_ids = {t["task_id"] for t in tasks if t["status"] == "DONE"}
    running_tasks = [by_id[tid] for tid in running_set if tid in by_id]

    ready_candidates = [
        t for t in tasks
        if t["task_id"] not in running_set
        and t["status"] == "NOT_DONE"
        and t.get("runtime_status") not in ("running", "paused")
        and all(d in done_ids for d in (t.get("dependencies") or []))
    ]

    selected: List[Dict[str, Any]] = []
    conflicts: List[Dict[str, Any]] = []

    if slots > 0:
        for cand in ready_candidates:
            if len(selected) >= slots:
                break
            # High-risk tasks that still require approval only run alone
            c_cons = cand.get("execution_constraints") or {}
            conflict_reason = None
            for active in running_tasks + selected:
                is_conf, reason = tasks_conflict(cand, active)
                if is_conf:
                    conflict_reason = reason
                    conflicts.append({
                        "task_id": cand["task_id"],
                        "conflicts_with": active["task_id"],
                        "reason": reason,
                    })
                    break
            if conflict_reason:
                continue
            if c_cons.get("requires_approval") and (running_tasks or selected):
                continue
            selected.append(cand)
            if c_cons.get("requires_approval"):
                break

    return {
        "ok": True,
        "dispatch": [t["task_id"] for t in selected],
        "dispatch_tasks": selected,
        "running": sorted(running_set),
        "ready_count": len(ready_candidates),
        "done_count": len(done_ids),
        "blocked": prop["cascade_blocked_ids"],
        "conflicts": conflicts,
        "available_slots": slots,
    }


def replan_workflow(
    existing_workflow: Dict[str, Any],
    proposed_tasks: List[Dict[str, Any]],
    new_goal: str | None = None,
) -> Dict[str, Any]:
    """
    Dynamic replan merge:
      - Preserves every already-DONE task with valid evidence untouched!
      - Replaces or appends pending/failed/blocked tasks from `proposed_tasks`
      - Validates dependency graph & ensures zero cycles before returning v+1.
    """
    raw_wf = existing_workflow.get("workflow") if isinstance(existing_workflow, dict) and isinstance(existing_workflow.get("workflow"), dict) else existing_workflow
    wf = normalize_mission_to_workflow(raw_wf)
    preserved: List[Dict[str, Any]] = []
    preserved_ids: Set[str] = set()

    for t in wf["tasks"]:
        if t["status"] == "DONE":
            preserved.append(t)
            preserved_ids.add(t["task_id"])

    merged: List[Dict[str, Any]] = list(preserved)
    seen_ids: Set[str] = set(preserved_ids)

    for idx, raw_t in enumerate(proposed_tasks or []):
        nt = normalize_task_contract(raw_t, index=len(merged) + idx)
        tid = nt["task_id"]
        if tid in preserved_ids:
            # Never overwrite an already-DONE task on replan
            continue
        if tid in seen_ids:
            # Deduplicate new proposed ids deterministically
            suffix = 2
            while f"{tid}_{suffix}" in seen_ids:
                suffix += 1
            nt["task_id"] = f"{tid}_{suffix}"
        seen_ids.add(nt["task_id"])
        # Drop stale dependencies pointing to replaced failed tasks if not in merged plan
        merged.append(nt)

    # Filter out dangling deps that belonged to replaced/dropped non-DONE tasks?
    # Better: fail validation if caller passed invalid dep; only keep deps inside seen_ids
    dep_check = detect_dependency_issues(merged)
    if not dep_check["ok"]:
        return {
            "ok": False,
            "error": "INVALID_REPLAN_GRAPH",
            "invalid_dependencies": dep_check["invalid_dependencies"],
            "cycles": dep_check["cycles"],
            "preserved_done_ids": sorted(preserved_ids),
            "workflow": wf,
        }

    next_wf = {
        **wf,
        "plan_version": int(wf.get("plan_version") or 1) + 1,
        "goal": new_goal.strip() if isinstance(new_goal, str) and new_goal.strip() else wf["goal"],
        "tasks": merged,
    }
    return {
        "ok": True,
        "workflow": next_wf,
        "plan_version": next_wf["plan_version"],
        "preserved_done_ids": sorted(preserved_ids),
        "new_or_updated_ids": [t["task_id"] for t in merged if t["task_id"] not in preserved_ids],
    }
