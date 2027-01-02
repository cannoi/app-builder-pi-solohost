"""
Lightweight Python Stdlib CLI & Bounded JSONL Stdio Worker.

Supports:
  1) One-shot mode: `python3 -m workflow_engine.cli --cmd <op>` reading JSON from stdin
  2) Persistent bounded stdio JSONL worker: `python3 -m workflow_engine.cli --worker`
     - Exits cleanly on EOF (zero orphan daemon processes)
     - Zero external packages, <20 MB RSS on Raspberry Pi / SoloHost
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import Any, Callable, Dict

from . import (
    CONTRACT_SCHEMA_VERSION,
    load_checkpoint,
    plan_waves,
    prepare_resume,
    propagate_failures,
    replan_workflow,
    require_pre_edit_diagnosis,
    save_checkpoint,
    schedule_next_batch,
    validate_root_cause_report,
    validate_workflow_contract,
    verify_task_outcome,
    verify_workflow_completion,
)


def _cmd_health(_payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "ok": True,
        "engine": "workflow_engine_python",
        "schema_version": CONTRACT_SCHEMA_VERSION,
        "python": sys.version.split()[0],
    }


def _cmd_validate(payload: Dict[str, Any]) -> Dict[str, Any]:
    wf = payload.get("workflow", payload)
    ext = set(payload.get("external_ids") or [])
    return validate_workflow_contract(wf, external_ids=ext or None)


def _cmd_plan_waves(payload: Dict[str, Any]) -> Dict[str, Any]:
    wf = payload.get("workflow", payload)
    return plan_waves(wf, max_concurrency=payload.get("max_concurrency"))


def _cmd_schedule_next(payload: Dict[str, Any]) -> Dict[str, Any]:
    wf = payload.get("workflow", payload)
    return schedule_next_batch(
        wf,
        running_task_ids=payload.get("running_task_ids"),
        max_concurrency=payload.get("max_concurrency"),
    )


def _cmd_propagate_failures(payload: Dict[str, Any]) -> Dict[str, Any]:
    wf = payload.get("workflow", payload)
    return propagate_failures(wf)


def _cmd_replan(payload: Dict[str, Any]) -> Dict[str, Any]:
    return replan_workflow(
        payload.get("workflow") or {},
        payload.get("proposed_tasks") or [],
        new_goal=payload.get("new_goal"),
    )


def _cmd_verify_task(payload: Dict[str, Any]) -> Dict[str, Any]:
    return verify_task_outcome(
        payload.get("task") or {},
        result=payload.get("result"),
    )


def _cmd_verify_workflow(payload: Dict[str, Any]) -> Dict[str, Any]:
    wf = payload.get("workflow", payload)
    return verify_workflow_completion(wf)


def _cmd_checkpoint_save(payload: Dict[str, Any]) -> Dict[str, Any]:
    ckpt_dir = str(payload.get("checkpoint_dir") or "").strip()
    if not ckpt_dir:
        return {"ok": False, "error": "checkpoint_dir is required"}
    return save_checkpoint(
        ckpt_dir,
        payload.get("workflow") or {},
        context=payload.get("context"),
        model_switch=payload.get("model_switch"),
    )


def _cmd_checkpoint_load(payload: Dict[str, Any]) -> Dict[str, Any]:
    ckpt_dir = str(payload.get("checkpoint_dir") or "").strip()
    wf_id = str(payload.get("workflow_id") or "").strip()
    if not ckpt_dir or not wf_id:
        return {"ok": False, "error": "checkpoint_dir and workflow_id are required"}
    return load_checkpoint(
        ckpt_dir,
        wf_id,
        expected_project_id=payload.get("expected_project_id"),
    )


def _cmd_prepare_resume(payload: Dict[str, Any]) -> Dict[str, Any]:
    return prepare_resume(
        payload.get("checkpoint") or payload.get("workflow") or {},
        new_model=payload.get("new_model"),
        reset_failed=bool(payload.get("reset_failed", False)),
    )


def _cmd_validate_root_cause(payload: Dict[str, Any]) -> Dict[str, Any]:
    if "task" in payload:
        return require_pre_edit_diagnosis(payload.get("task") or {}, workflow=payload.get("workflow"))
    return validate_root_cause_report(
        payload.get("report") or payload,
        require_approval=bool(payload.get("require_approval", False)),
    )


DISPATCH: Dict[str, Callable[[Dict[str, Any]], Dict[str, Any]]] = {
    "health": _cmd_health,
    "validate": _cmd_validate,
    "plan_waves": _cmd_plan_waves,
    "schedule_next": _cmd_schedule_next,
    "propagate_failures": _cmd_propagate_failures,
    "replan": _cmd_replan,
    "verify_task": _cmd_verify_task,
    "verify_workflow": _cmd_verify_workflow,
    "checkpoint_save": _cmd_checkpoint_save,
    "checkpoint_load": _cmd_checkpoint_load,
    "prepare_resume": _cmd_prepare_resume,
    "validate_root_cause": _cmd_validate_root_cause,
}


def execute_op(cmd: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    fn = DISPATCH.get(str(cmd or "").strip())
    if not fn:
        return {"ok": False, "error": f"UNKNOWN_COMMAND: {cmd}"}
    try:
        return fn(payload if isinstance(payload, dict) else {})
    except Exception as exc:
        return {"ok": False, "error": f"ENGINE_ERROR: {exc}"}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Universal Python Workflow Engine CLI")
    parser.add_argument("--cmd", default="", help="One-shot command name")
    parser.add_argument("--worker", action="store_true", help="Run JSONL stdio worker until stdin EOF")
    args = parser.parse_args(argv)

    if args.worker:
        for line in sys.stdin:
            raw = line.strip()
            if not raw:
                continue
            req_id = None
            try:
                req = json.loads(raw)
                req_id = req.get("id")
                res = execute_op(req.get("cmd", ""), req.get("payload") or {})
                out = {"id": req_id, "ok": bool(res.get("ok", True)), "result": res}
            except Exception as exc:
                out = {"id": req_id, "ok": False, "error": str(exc)}
            sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        return 0

    raw_in = sys.stdin.read().strip()
    payload = json.loads(raw_in) if raw_in else {}
    cmd = args.cmd or payload.get("cmd") or "health"
    res = execute_op(cmd, payload.get("payload") if "payload" in payload and not args.cmd else payload)
    sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
