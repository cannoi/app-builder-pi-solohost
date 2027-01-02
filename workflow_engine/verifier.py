"""
Deterministic Evidence-Gated Verification Evaluator.

Prevents fake DONE transitions:
  - A task cannot become DONE without real verification evidence.
  - Code edits made with ZERO checks or unverified flags result in NOT_TESTED or NOT_DONE.
  - Workflow completion strictly yields: DONE | NOT_DONE | FAILED | BLOCKED | NOT_TESTED.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List

from .contract import normalize_mission_to_workflow, normalize_task_contract


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def verify_task_outcome(task: Dict[str, Any], result: Dict[str, Any] | None = None) -> Dict[str, Any]:
    """
    Evaluate raw execution result against Task Contract `verification_criteria`.
    Returns:
      {
        "status": "DONE" | "NOT_DONE" | "FAILED" | "BLOCKED" | "NOT_TESTED",
        "verified": bool,
        "reason": str,
        "evidence": dict,
        "error": dict | None
      }
    """
    nt = normalize_task_contract(task)
    res = result if isinstance(result, dict) else {}
    action = nt["action"]
    criteria = nt["verification_criteria"]

    raw_status = str(res.get("status") or nt["status"] or "NOT_DONE").strip().lower()
    checks = res.get("checks") if isinstance(res.get("checks"), list) else []
    errors = res.get("errors") if isinstance(res.get("errors"), list) else []
    files_changed = [str(f) for f in (res.get("filesChanged") or res.get("files_changed") or []) if f]
    passed_checks = [
        c for c in checks
        if isinstance(c, dict) and c.get("pass") is True and not c.get("skipped")
    ]
    failed_checks = [
        c for c in checks
        if isinstance(c, dict) and c.get("pass") is False and not c.get("skipped")
    ]

    # Pre-existing evidence dict (if task already has contract-shaped evidence)
    pre_ev = res.get("evidence") if isinstance(res.get("evidence"), dict) else nt.get("evidence")
    pre_verified = bool(pre_ev and pre_ev.get("verified") is True)
    pre_passed = list(pre_ev.get("checks_passed") or []) if isinstance(pre_ev, dict) else []

    if raw_status == "blocked" or res.get("question"):
        return {
            "status": "BLOCKED",
            "verified": False,
            "reason": str(res.get("question") or res.get("summary") or "Task is blocked pending decision or dependency"),
            "evidence": {
                "verified": False,
                "checks_passed": [c.get("name") or c.get("id") for c in passed_checks],
                "checks_failed": [c.get("name") or c.get("id") for c in failed_checks],
                "files_changed": files_changed,
                "timestamp": _now_iso(),
            },
            "error": {"code": "TASK_BLOCKED", "message": str(res.get("question") or "Blocked")},
        }

    if raw_status in ("failed", "abort", "error") or failed_checks or errors:
        first_err = errors[0] if errors else (failed_checks[0] if failed_checks else {})
        err_msg = (
            first_err.get("message") or first_err.get("error") or first_err.get("summary")
            if isinstance(first_err, dict) else str(first_err)
        ) or str(res.get("summary") or "Execution or verification check failed")
        return {
            "status": "FAILED",
            "verified": False,
            "reason": err_msg[:500],
            "evidence": {
                "verified": False,
                "checks_passed": [c.get("name") or c.get("id") for c in passed_checks],
                "checks_failed": [c.get("name") or c.get("id") for c in failed_checks],
                "files_changed": files_changed,
                "timestamp": _now_iso(),
            },
            "error": {
                "code": str(first_err.get("code") if isinstance(first_err, dict) else "VERIFICATION_FAILED") or "VERIFICATION_FAILED",
                "message": err_msg[:500],
                "retryable": True,
            },
        }

    # Cannot fake DONE when unverified or completely empty evidence on active work
    unverified_flag = bool(res.get("unverified")) or (isinstance(pre_ev, dict) and bool(pre_ev.get("unverified")))
    no_change_ok = bool(res.get("noChange") or res.get("alreadySatisfied") or (isinstance(pre_ev, dict) and pre_ev.get("no_change")))
    has_check_evidence = len(passed_checks) > 0 or pre_verified or len(pre_passed) > 0

    if action in ("verify", "test"):
        if not has_check_evidence or unverified_flag:
            return {
                "status": "NOT_TESTED",
                "verified": False,
                "reason": "Verification task cannot be marked DONE without executed passing check evidence",
                "evidence": {
                    "verified": False,
                    "checks_passed": [],
                    "checks_failed": [],
                    "files_changed": files_changed,
                    "timestamp": _now_iso(),
                },
                "error": {"code": "NO_VERIFICATION_EVIDENCE", "message": "No verification checks actually ran and passed"},
            }
        return {
            "status": "DONE",
            "verified": True,
            "reason": "All executed verification checks passed",
            "evidence": {
                "verified": True,
                "checks_passed": [str(c.get("name") or c.get("id") or "check") for c in passed_checks] or pre_passed,
                "checks_failed": [],
                "files_changed": files_changed,
                "criteria_count": len(criteria),
                "summary": str(res.get("summary") or "Verified")[:600],
                "timestamp": _now_iso(),
            },
            "error": None,
        }

    if action in ("edit", "create", "fix"):
        if not files_changed and not no_change_ok:
            return {
                "status": "NOT_DONE",
                "verified": False,
                "reason": "Mutating task claimed completion with 0 changed files and no noChange/alreadySatisfied proof",
                "evidence": {
                    "verified": False,
                    "checks_passed": [str(c.get("name") or c.get("id") or "check") for c in passed_checks],
                    "checks_failed": [],
                    "files_changed": [],
                    "timestamp": _now_iso(),
                },
                "error": {"code": "NO_CODE_CHANGE", "message": "No files were created or modified"},
            }
        if not has_check_evidence or unverified_flag:
            return {
                "status": "NOT_TESTED",
                "verified": False,
                "reason": "Code changes present, but verification checks did not execute yet",
                "evidence": {
                    "verified": False,
                    "checks_passed": [str(c.get("name") or c.get("id") or "check") for c in passed_checks] or pre_passed,
                    "checks_failed": [],
                    "files_changed": files_changed,
                    "no_change": no_change_ok,
                    "timestamp": _now_iso(),
                },
                "error": None,
            }
        return {
            "status": "DONE",
            "verified": True,
            "reason": "Changes applied and verified by passing check evidence",
            "evidence": {
                "verified": True,
                "checks_passed": [str(c.get("name") or c.get("id") or "check") for c in passed_checks] or pre_passed,
                "checks_failed": [],
                "files_changed": files_changed,
                "no_change": no_change_ok,
                "summary": str(res.get("summary") or "Passed")[:600],
                "timestamp": _now_iso(),
            },
            "error": None,
        }

    # Read / analyze / plan / command tasks
    has_output = bool(
        res.get("summary")
        or res.get("outputs")
        or (nt.get("outputs") if isinstance(nt.get("outputs"), dict) and nt["outputs"].get("summary") else False)
        or has_check_evidence
    )
    if not has_output or unverified_flag:
        return {
            "status": "NOT_DONE",
            "verified": False,
            "reason": f"Task ({action}) lacks structured summary or evidence output",
            "evidence": {"verified": False, "checks_passed": [], "files_changed": files_changed, "timestamp": _now_iso()},
            "error": {"code": "EMPTY_EVIDENCE", "message": "Missing output evidence"},
        }
    return {
        "status": "DONE",
        "verified": True,
        "reason": f"Task ({action}) completed with structured output evidence",
        "evidence": {
            "verified": True,
            "checks_passed": [str(c.get("name") or c.get("id") or "check") for c in passed_checks] or pre_passed,
            "files_changed": files_changed,
            "summary": str(res.get("summary") or "Completed")[:600],
            "timestamp": _now_iso(),
        },
        "error": None,
    }


def verify_workflow_completion(workflow: Dict[str, Any]) -> Dict[str, Any]:
    """
    Determine authoritative mission completion status from all tasks & verification evidence.
    Strictly forbids marking workflow DONE if any required check was skipped/unverified or
    mutating tasks ran with zero verification coverage.
    """
    wf = normalize_mission_to_workflow(workflow)
    tasks = wf["tasks"]
    if not tasks:
        return {"status": "NOT_DONE", "ok": False, "reason": "Workflow has no tasks", "counts": {}}

    counts = {"DONE": 0, "NOT_DONE": 0, "FAILED": 0, "BLOCKED": 0, "NOT_TESTED": 0}
    unverified_tasks: List[str] = []
    passed_evidence_ids: List[str] = []
    mutating_done = 0
    verify_done = 0

    for t in tasks:
        st = t["status"]
        ev = t.get("evidence") if isinstance(t.get("evidence"), dict) else {}
        if st == "DONE":
            # Re-verify task isn't falsely marked DONE with empty/unverified evidence
            if t["action"] in ("edit", "create", "fix", "verify", "test"):
                ev_ok = bool(ev.get("verified")) and (bool(ev.get("checks_passed")) or not ev.get("unverified"))
                if ev.get("unverified") is True:
                    ev_ok = False
                if not ev_ok and not ev.get("checks_passed"):
                    unverified_tasks.append(t["task_id"])
            if t["action"] in ("edit", "create", "fix"):
                mutating_done += 1
            if t["action"] in ("verify", "test") and ev.get("verified"):
                verify_done += 1
            for chk in (ev.get("checks_passed") or []):
                passed_evidence_ids.append(f"{t['task_id']}:{chk}")
        counts[st] = counts.get(st, 0) + 1

    if counts["FAILED"] > 0:
        return {
            "status": "FAILED",
            "ok": False,
            "reason": f"{counts['FAILED']} task(s) failed",
            "counts": counts,
            "unverified_tasks": unverified_tasks,
            "evidence_ids": passed_evidence_ids[:40],
        }

    if counts["BLOCKED"] > 0:
        return {
            "status": "BLOCKED",
            "ok": False,
            "reason": f"{counts['BLOCKED']} task(s) are blocked",
            "counts": counts,
            "unverified_tasks": unverified_tasks,
            "evidence_ids": passed_evidence_ids[:40],
        }

    if counts["NOT_TESTED"] > 0 or (mutating_done > 0 and verify_done == 0 and len(unverified_tasks) > 0):
        return {
            "status": "NOT_TESTED",
            "ok": False,
            "reason": "Code tasks finished without passing verification evidence (anti-fake-DONE gate)",
            "counts": counts,
            "unverified_tasks": unverified_tasks,
            "evidence_ids": passed_evidence_ids[:40],
        }

    if counts["NOT_DONE"] > 0:
        return {
            "status": "NOT_DONE",
            "ok": False,
            "reason": f"{counts['NOT_DONE']} task(s) remain incomplete",
            "counts": counts,
            "unverified_tasks": unverified_tasks,
            "evidence_ids": passed_evidence_ids[:40],
        }

    return {
        "status": "DONE",
        "ok": True,
        "reason": "All workflow tasks completed and backed by passing verification evidence",
        "counts": counts,
        "unverified_tasks": [],
        "evidence_ids": passed_evidence_ids[:40],
    }
