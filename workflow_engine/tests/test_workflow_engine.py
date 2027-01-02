"""Unit tests for Universal Python Workflow Engine (stdlib unittest)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from workflow_engine import (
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


class WorkflowEngineTests(unittest.TestCase):
    def test_validates_contract_and_detects_cycle_or_missing_dep(self):
        good = {
            "workflow_id": "wf_1",
            "tasks": [
                {
                    "task_id": "t1",
                    "objective": "Create store",
                    "action": "create",
                    "inputs": {"writes": ["src/store.js"]},
                    "outputs": {},
                    "dependencies": [],
                    "execution_constraints": {"write_paths": ["src/store.js"]},
                    "verification_criteria": ["Syntax check passes"],
                    "status": "NOT_DONE",
                },
                {
                    "task_id": "t2",
                    "objective": "Verify store",
                    "action": "verify",
                    "inputs": {"reads": ["src/store.js"]},
                    "outputs": {},
                    "dependencies": ["t1"],
                    "execution_constraints": {"allow_parallel": False},
                    "verification_criteria": ["Unit test passes"],
                    "status": "NOT_DONE",
                },
            ],
        }
        res_ok = validate_workflow_contract(good)
        self.assertTrue(res_ok["ok"], res_ok)
        self.assertEqual(res_ok["workflow"]["schema_version"], CONTRACT_SCHEMA_VERSION)

        cyclic = {
            "workflow_id": "wf_bad",
            "tasks": [
                {"task_id": "a", "objective": "A", "action": "edit", "inputs": {}, "outputs": {}, "dependencies": ["b"], "execution_constraints": {}, "verification_criteria": ["v"], "status": "NOT_DONE"},
                {"task_id": "b", "objective": "B", "action": "edit", "inputs": {}, "outputs": {}, "dependencies": ["a"], "execution_constraints": {}, "verification_criteria": ["v"], "status": "NOT_DONE"},
            ],
        }
        res_cyc = validate_workflow_contract(cyclic)
        self.assertFalse(res_cyc["ok"])
        self.assertTrue(len(res_cyc["cycles"]) >= 1)

        missing_dep = {
            "workflow_id": "wf_miss",
            "tasks": [
                {"task_id": "a", "objective": "A", "action": "edit", "inputs": {}, "outputs": {}, "dependencies": ["ghost"], "execution_constraints": {}, "verification_criteria": ["v"], "status": "NOT_DONE"},
            ],
        }
        res_miss = validate_workflow_contract(missing_dep)
        self.assertFalse(res_miss["ok"])
        self.assertEqual(res_miss["invalid_dependencies"][0]["dependency"], "ghost")

    def test_parallel_waves_respect_concurrency_and_file_conflicts(self):
        wf = {
            "workflow_id": "wf_par",
            "max_concurrency": 3,
            "tasks": [
                {"task_id": "t_ui", "objective": "UI", "action": "edit", "execution_constraints": {"write_paths": ["public/app.js"]}, "verification_criteria": ["ok"], "status": "NOT_DONE"},
                {"task_id": "t_api", "objective": "API", "action": "edit", "execution_constraints": {"write_paths": ["src/routes.js"]}, "verification_criteria": ["ok"], "status": "NOT_DONE"},
                {"task_id": "t_ui_2", "objective": "UI conflict", "action": "edit", "execution_constraints": {"write_paths": ["public/app.js"]}, "verification_criteria": ["ok"], "status": "NOT_DONE"},
                {"task_id": "t_verify", "objective": "Verify all", "action": "verify", "dependencies": ["t_ui", "t_api", "t_ui_2"], "execution_constraints": {"allow_parallel": False}, "verification_criteria": ["all pass"], "status": "NOT_DONE"},
            ],
        }
        waves = plan_waves(wf)
        self.assertTrue(waves["ok"])
        # Wave 1 must combine t_ui and t_api (disjoint writes), but exclude t_ui_2 (conflicting on public/app.js)
        self.assertEqual(waves["waves"][0], ["t_ui", "t_api"])
        self.assertEqual(waves["waves"][1], ["t_ui_2"])
        self.assertEqual(waves["waves"][2], ["t_verify"])

        # Schedule next when t_ui is already running should only pick t_api
        tick = schedule_next_batch(wf, running_task_ids=["t_ui"], max_concurrency=3)
        self.assertEqual(tick["dispatch"], ["t_api"])

    def test_failure_cascade_blocks_dependents_not_unrelated(self):
        wf = {
            "workflow_id": "wf_fail",
            "tasks": [
                {"task_id": "db", "objective": "DB", "action": "edit", "verification_criteria": ["ok"], "status": "FAILED", "error": {"code": "DB_ERR", "message": "Schema failed"}},
                {"task_id": "api", "objective": "API", "action": "edit", "dependencies": ["db"], "verification_criteria": ["ok"], "status": "NOT_DONE"},
                {"task_id": "ui", "objective": "UI", "action": "edit", "dependencies": ["api"], "verification_criteria": ["ok"], "status": "NOT_DONE"},
                {"task_id": "docs", "objective": "Docs", "action": "edit", "dependencies": [], "execution_constraints": {"write_paths": ["README.md"]}, "verification_criteria": ["ok"], "status": "NOT_DONE"},
            ],
        }
        prop = propagate_failures(wf)
        by_id = {t["task_id"]: t for t in prop["workflow"]["tasks"]}
        self.assertEqual(by_id["api"]["status"], "BLOCKED")
        self.assertEqual(by_id["ui"]["status"], "BLOCKED")
        self.assertEqual(by_id["docs"]["status"], "NOT_DONE")
        self.assertEqual(by_id["ui"]["blocked_by"], ["api"])

    def test_checkpoint_resume_preserves_done_and_switches_models(self):
        wf = {
            "workflow_id": "wf_ckpt",
            "project_id": "proj_1",
            "current_model": "gemini:gemini-2.5-flash",
            "tasks": [
                {
                    "task_id": "t1",
                    "objective": "Task 1",
                    "action": "edit",
                    "execution_constraints": {"write_paths": ["a.js"]},
                    "verification_criteria": ["syntax"],
                    "status": "DONE",
                    "evidence": {"verified": True, "checks_passed": ["syntax"], "files_changed": ["a.js"], "summary": "Done a.js"},
                },
                {
                    "task_id": "t2",
                    "objective": "Task 2 interrupted mid-run",
                    "action": "edit",
                    "dependencies": ["t1"],
                    "execution_constraints": {"write_paths": ["b.js"]},
                    "verification_criteria": ["syntax"],
                    "status": "NOT_DONE",
                    "runtime_status": "running",
                },
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            saved = save_checkpoint(tmp, wf, model_switch={"from": "gemini:gemini-2.5-flash", "to": "deepseek:deepseek-chat", "reason": "quota_fallback"})
            self.assertTrue(saved["ok"])
            self.assertTrue(Path(saved["path"]).is_file())

            # Project isolation check
            mismatch = load_checkpoint(tmp, "wf_ckpt", expected_project_id="other_proj")
            self.assertFalse(mismatch["ok"])

            loaded = load_checkpoint(tmp, "wf_ckpt", expected_project_id="proj_1")
            self.assertTrue(loaded["ok"])

            resumed = prepare_resume(loaded["checkpoint"], new_model="deepseek:deepseek-chat")
            self.assertEqual(resumed["skip_done_ids"], ["t1"])
            self.assertEqual(resumed["resume_candidate_ids"], ["t2"])
            self.assertEqual(resumed["current_model"], "deepseek:deepseek-chat")
            self.assertEqual(resumed["handoff_digest"]["done_tasks"][0]["task_id"], "t1")

    def test_no_fake_done_verification_gate_and_replan_preserves_done(self):
        t_edit = {"task_id": "t1", "objective": "Edit", "action": "edit", "verification_criteria": ["test"]}
        # Claim passed with 0 changed files & no noChange
        v1 = verify_task_outcome(t_edit, {"status": "passed", "filesChanged": [], "checks": [{"name": "lint", "pass": True}]})
        self.assertEqual(v1["status"], "NOT_DONE")

        # Claim passed with changed files but no verification check ran
        v2 = verify_task_outcome(t_edit, {"status": "passed", "filesChanged": ["src/a.js"], "checks": [], "unverified": True})
        self.assertEqual(v2["status"], "NOT_TESTED")

        # Workflow with verify task marked DONE without evidence -> NOT_TESTED
        wf_fake = {
            "workflow_id": "wf_fake",
            "tasks": [
                {"task_id": "t1", "objective": "Edit", "action": "edit", "verification_criteria": ["ok"], "status": "DONE", "evidence": {"verified": False, "unverified": True, "files_changed": ["a.js"]}},
                {"task_id": "t2", "objective": "Verify", "action": "verify", "dependencies": ["t1"], "verification_criteria": ["ok"], "status": "DONE", "evidence": {"verified": False, "checks_passed": []}},
            ],
        }
        verdict = verify_workflow_completion(wf_fake)
        self.assertEqual(verdict["status"], "NOT_TESTED")

        # Replan preserves DONE t1
        wf_ok = {
            "workflow_id": "wf_replan",
            "tasks": [
                {"task_id": "t1", "objective": "T1", "action": "edit", "verification_criteria": ["ok"], "status": "DONE", "evidence": {"verified": True, "checks_passed": ["lint"], "files_changed": ["a.js"]}},
                {"task_id": "t2", "objective": "T2 broken", "action": "edit", "dependencies": ["t1"], "verification_criteria": ["ok"], "status": "FAILED"},
            ],
        }
        rep = replan_workflow(wf_ok, [{"task_id": "t2_fix", "objective": "New T2", "action": "fix", "dependencies": ["t1"], "verification_criteria": ["ok"]}])
        self.assertTrue(rep["ok"])
        self.assertIn("t1", rep["preserved_done_ids"])

    def test_root_cause_validator_and_cli_worker(self):
        rc_bad = validate_root_cause_report({"affected_files": [], "root_cause_hypothesis": "broken"})
        self.assertFalse(rc_bad["ok"])
        rc_good = validate_root_cause_report({
            "project_structure": "Express + Vite",
            "entrypoints": ["src/server.js"],
            "execution_flow": "UI -> POST /api/items -> sqlite",
            "affected_files": ["src/routes.js"],
            "root_cause_hypothesis": "Route misses await before db insert",
            "evidence_refs": ["src/routes.js:42"],
            "minimal_fix_plan": "Add await before db.insert",
            "verification_criteria": ["POST /api/items returns persisted row"],
            "approval": True,
        }, require_approval=True)
        self.assertTrue(rc_good["ok"])

        pre = require_pre_edit_diagnosis({"task_id": "t1", "objective": "Fix bug", "action": "edit", "verification_criteria": ["ok"]})
        self.assertFalse(pre["ok"])

        # CLI worker stdio roundtrip
        proc = subprocess.Popen(
            [sys.executable, "-m", "workflow_engine.cli", "--worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        req = json.dumps({"id": 1, "cmd": "health", "payload": {}}) + "\n"
        out, err = proc.communicate(req, timeout=5)
        self.assertEqual(proc.returncode, 0, err)
        parsed = json.loads(out.strip())
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["result"]["engine"], "workflow_engine_python")


if __name__ == "__main__":
    unittest.main()
