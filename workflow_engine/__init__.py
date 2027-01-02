"""
Universal Python Workflow Engine (stdlib-only) for App Builder for Pi SoloHost.

Modules:
  - contract: Universal JSON Task Contract (v1.0), schema validation, cycle & dep checks
  - root_cause: 8-step Root Cause Intelligence gate prior to code modification
  - dag: DAG wave scheduling, file write/read conflict blocking, cascade failure blocking, replan
  - verifier: Evidence-gated verification transitions (DONE | NOT_DONE | FAILED | BLOCKED | NOT_TESTED)
  - checkpoint: Atomic checkpoint persistence, crash resume & model-switch handoff
  - cli: One-shot JSON command runner & lightweight stdin/stdout JSONL worker
"""

from .contract import (
    CONTRACT_SCHEMA_VERSION,
    CANONICAL_STATUSES,
    VALID_ACTIONS,
    normalize_mission_to_workflow,
    validate_task_contract,
    validate_workflow_contract,
)
from .root_cause import (
    ROOT_CAUSE_STEPS,
    validate_root_cause_report,
    require_pre_edit_diagnosis,
)
from .dag import (
    paths_overlap,
    plan_waves,
    schedule_next_batch,
    propagate_failures,
    replan_workflow,
)
from .verifier import (
    verify_task_outcome,
    verify_workflow_completion,
)
from .checkpoint import (
    save_checkpoint,
    load_checkpoint,
    prepare_resume,
)

__all__ = [
    "CONTRACT_SCHEMA_VERSION",
    "CANONICAL_STATUSES",
    "VALID_ACTIONS",
    "ROOT_CAUSE_STEPS",
    "normalize_mission_to_workflow",
    "validate_task_contract",
    "validate_workflow_contract",
    "validate_root_cause_report",
    "require_pre_edit_diagnosis",
    "paths_overlap",
    "plan_waves",
    "schedule_next_batch",
    "propagate_failures",
    "replan_workflow",
    "verify_task_outcome",
    "verify_workflow_completion",
    "save_checkpoint",
    "load_checkpoint",
    "prepare_resume",
]
