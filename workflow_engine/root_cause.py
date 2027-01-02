"""
Root Cause Intelligence validator (8-step structured diagnosis before code changes).

Enforces:
  1. project_structure
  2. entrypoints
  3. execution_flow
  4. affected_files
  5. root_cause_hypothesis
  6. minimal_fix_plan
  7. verification_criteria
  8. approval (when mutating changes require confirmation)
"""
from __future__ import annotations

from typing import Any, Dict, List

ROOT_CAUSE_STEPS = (
    "project_structure",
    "entrypoints",
    "execution_flow",
    "affected_files",
    "root_cause_hypothesis",
    "minimal_fix_plan",
    "verification_criteria",
    "approval",
)

MUTATING_ACTIONS = frozenset({"edit", "create", "fix"})


def validate_root_cause_report(report: Any, require_approval: bool = False) -> Dict[str, Any]:
    if not isinstance(report, dict):
        return {
            "ok": False,
            "missing_steps": list(ROOT_CAUSE_STEPS),
            "errors": ["Root cause report must be a structured JSON object"],
            "coverage": 0.0,
        }

    missing: List[str] = []
    errors: List[str] = []

    if not report.get("project_structure"):
        missing.append("project_structure")
    if not report.get("entrypoints"):
        missing.append("entrypoints")
    if not report.get("execution_flow"):
        missing.append("execution_flow")

    affected = report.get("affected_files")
    if not isinstance(affected, list) or len([x for x in affected if str(x or "").strip()]) == 0:
        missing.append("affected_files")

    hyp = str(report.get("root_cause_hypothesis") or report.get("root_cause") or "").strip()
    if len(hyp) < 10:
        missing.append("root_cause_hypothesis")
    elif report.get("evidence_refs") is not None and len(report.get("evidence_refs") or []) == 0:
        errors.append("Root cause hypothesis cannot be accepted with empty evidence_refs")

    fix_plan = report.get("minimal_fix_plan") or report.get("minimal_fix")
    if not fix_plan:
        missing.append("minimal_fix_plan")

    vc = report.get("verification_criteria")
    if not isinstance(vc, list) or len(vc) == 0:
        missing.append("verification_criteria")

    approval = report.get("approval")
    if require_approval:
        approved = (approval is True) or (isinstance(approval, dict) and approval.get("approved") is True)
        if not approved:
            missing.append("approval")

    checked = 7 + (1 if require_approval else 0)
    satisfied = max(0, checked - len(missing))
    coverage = round(satisfied / float(checked), 2)

    if missing:
        errors.append(f"Missing diagnosis steps: {', '.join(missing)}")

    return {
        "ok": len(errors) == 0,
        "missing_steps": missing,
        "errors": errors,
        "coverage": coverage,
    }


def require_pre_edit_diagnosis(task: Dict[str, Any], workflow: Dict[str, Any] | None = None) -> Dict[str, Any]:
    """
    Check whether a mutating edit/fix task has sufficient pre-edit inspection context.
    Creation tasks starting from empty projects can proceed with structure/plan intent;
    edit/fix tasks on existing projects require either affected_files/targets/root_cause_ref
    or a valid workflow root_cause_report.
    """
    action = str(task.get("action") or "edit").lower()
    if action not in MUTATING_ACTIONS:
        return {"ok": True, "reason": "non_mutating_action"}

    inputs = task.get("inputs") if isinstance(task.get("inputs"), dict) else {}
    constraints = task.get("execution_constraints") if isinstance(task.get("execution_constraints"), dict) else {}

    has_targets = bool(inputs.get("targets") or constraints.get("write_paths") or inputs.get("writes"))
    has_root_cause_ref = bool(inputs.get("root_cause_ref") or task.get("root_cause_ref"))
    wf_rc = (workflow or {}).get("root_cause_report")

    if action == "create" and has_targets:
        return {"ok": True, "reason": "create_with_targets"}

    if wf_rc:
        rc_check = validate_root_cause_report(
            wf_rc,
            require_approval=bool(constraints.get("requires_approval", False)),
        )
        if rc_check["ok"] and has_targets:
            return {"ok": True, "reason": "verified_root_cause_report", "coverage": rc_check["coverage"]}
        if not rc_check["ok"]:
            return {
                "ok": False,
                "reason": "; ".join(rc_check["errors"]),
                "missing_steps": rc_check["missing_steps"],
            }

    # Allow bounded edits when grounded file targets & verification criteria exist
    if has_targets and (task.get("verification_criteria") or has_root_cause_ref):
        return {"ok": True, "reason": "grounded_targets_and_criteria"}

    return {
        "ok": False,
        "reason": "Pre-edit inspection required: missing affected targets or root-cause diagnosis before mutating code.",
        "missing_steps": ["affected_files", "root_cause_hypothesis"] if not has_targets else ["verification_criteria"],
    }
