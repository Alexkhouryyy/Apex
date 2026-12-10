"""Completion receipts across Work handoff, Team execution, and SQLite refresh."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace

import pytest

import config
from agent import goals, longterm, team, verification, work


@pytest.fixture
def runner(test_db, tmp_path, monkeypatch):
    monkeypatch.setattr(work, "WORK_DIR", tmp_path / "deliverables")
    monkeypatch.setattr(config, "AGENT_MODEL", "deepseek-flash")
    monkeypatch.setattr(config, "DEEPSEEK_API_KEY", "test")
    monkeypatch.setattr(team, "_active", {})
    monkeypatch.setattr(team, "_ready", None)
    monkeypatch.setattr(team.budget, "check", lambda: None)
    monkeypatch.setattr(team.provider, "get_client", lambda model: object())
    calls = []
    pending = deque()

    def draft(client, **request):
        calls.append(request["call_site"])
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text="Draft ready.")],
            stop_reason="end_turn",
            usage=SimpleNamespace(input_tokens=20, output_tokens=8),
        )

    def deferred_thread(*, target, args, **kwargs):
        return SimpleNamespace(start=lambda: pending.append((target, args)))

    def finish():
        target, args = pending.popleft()
        target(*args)
        work.sync_apex()

    monkeypatch.setattr(team.telemetry, "create", draft)
    monkeypatch.setattr(team, "Thread", deferred_thread)
    work.init_db()
    return SimpleNamespace(agent=SimpleNamespace(_all_tools=lambda: []), calls=calls,
                           pending=pending, finish=finish)


def goal_with(*criteria):
    goals.init_db()
    goals.set_goal("Prepare the report")
    gid = goals.list_goals()[0]["id"]
    for kind, spec, detail in criteria:
        verification.add_contract(gid, kind, spec, detail)
    return gid


def test_retries_keep_the_original_evidence_and_only_compare_changed_checks(runner, monkeypatch):
    tid = work.add_task(title="Draft the report")["id"]
    goal = goal_with(("contains", "report.md", "Approved"), ("file_exists", "table.csv", ""))
    first = work.give_to_apex(tid, runner.agent, goal_id=goal)
    with pytest.raises(work.ReviewConflict, match="finish or stop"):
        work.update_task(tid, status="done", expected_run_id=first["apex_run"])
    folder = Path(first["apex_folder"])
    (folder / "report.md").write_text("Draft", encoding="utf-8")
    (folder / "table.csv").write_text("id,total\n1,80\n", encoding="utf-8")
    runner.finish()

    original, = work.review_attempts(tid)
    assert original["run_id"] == first["apex_run"]
    assert original["status"] == "done" and original["verification_status"] == "failed"
    assert original["goal_id"] == goal and original["goal_title"] == "Prepare the report"
    assert [(c["status"], c["spec"]) for c in original["checks"]] == [
        ("failed", "report.md"), ("passed", "table.csv"),
    ]
    assert all(c["evidence"] for c in original["checks"])
    assert original["changes"] == [] and original["previous_run_id"] is None

    (folder / "report.md").write_text("Approved", encoding="utf-8")
    assert work.review_attempts(tid) == [original]
    work.update_task(tid, title="Revise the draft")
    second = work.give_to_apex(tid, runner.agent)  # A retry retains its goal.
    assert second["goal_id"] == goal and second["apex_run"] != first["apex_run"]
    retry_folder = Path(second["apex_folder"])
    assert retry_folder != folder and not (retry_folder / "report.md").exists()
    handoff = team.get(second["apex_run"])["context"]
    assert str(folder) in handoff and str(retry_folder) in handoff
    assert "report.md" in handoff and "failed" in handoff
    (retry_folder / "report.md").write_text("Approved", encoding="utf-8")
    (retry_folder / "table.csv").write_text("id,total\n1,80\n", encoding="utf-8")
    runner.finish()

    latest, previous = work.review_attempts(tid)
    assert previous == original and latest["previous_run_id"] == first["apex_run"]
    assert latest["verification_status"] == "verified"
    assert [(d["spec"], d["before"], d["after"]) for d in latest["changes"]] == [
        ("report.md", "failed", "passed"),
    ]
    assert all(c["status"] == "passed" for c in latest["checks"])
    assert work.get_task(tid)["status"] == "review"
    assert goals.list_goals()[0]["status"] == "active"

    (retry_folder / "report.md").unlink()
    monkeypatch.setattr(team, "_ready", None)
    monkeypatch.setattr(verification, "verify",
                        lambda *a, **kw: pytest.fail("Reading an attempt ran its checks again"))
    for _ in range(3):
        work.sync_apex()
        assert work.review_attempts(tid) == [latest, original]
    assert verification.history(goal) == []


def test_criteria_changed_after_handoff_are_unknown_and_never_run(runner):
    tid = work.add_task(title="Prepare summary")["id"]
    goal = goal_with(("file_exists", "result.md", ""))
    work.give_to_apex(tid, runner.agent, goal_id=goal)
    verification.add_contract(goal, "contains", "result.md", "new wording")
    runner.finish()

    attempt, = work.review_attempts(tid)
    assert attempt["verification_status"] == "unknown"
    assert "changed" in attempt["reason"].lower()
    assert [(c["spec"], c["status"]) for c in attempt["checks"]] == [("result.md", "unknown")]
    assert verification.history(goal) == []


def test_missing_file_is_failed_and_manual_judgment_is_pending(runner):
    tid = work.add_task(title="Prepare attachment")["id"]
    goal = goal_with(("file_exists", "attachment.pdf", ""), ("manual", "Owner reads the attachment", ""))
    work.give_to_apex(tid, runner.agent, goal_id=goal)
    runner.finish()
    attempt, = work.review_attempts(tid)
    assert attempt["verification_status"] == "failed"
    assert [c["status"] for c in attempt["checks"]] == ["failed", "pending"]
    assert "missing" in attempt["checks"][0]["evidence"].lower()

    retry = work.give_to_apex(tid, runner.agent)
    Path(retry["apex_folder"], "attachment.pdf").write_bytes(b"sample")
    runner.finish()
    latest = work.review_attempts(tid)[0]
    assert latest["verification_status"] == "pending"
    assert [c["status"] for c in latest["checks"]] == ["passed", "pending"]


def test_replacing_a_criterion_between_retries_is_a_removal_and_an_addition(runner):
    tid = work.add_task(title="Prepare a report")["id"]
    goal = goal_with(("contains", "result.md", "approved"))
    given = work.give_to_apex(tid, runner.agent, goal_id=goal)
    Path(given["apex_folder"], "result.md").write_text("revised", encoding="utf-8")
    runner.finish()
    previous, = work.review_attempts(tid)
    with longterm._conn() as db:
        db.execute("UPDATE goal_contracts SET detail=? WHERE goal_id=?", ("revised", goal))
    retry = work.give_to_apex(tid, runner.agent)
    Path(retry["apex_folder"], "result.md").write_text("revised", encoding="utf-8")
    runner.finish()
    latest, earlier = work.review_attempts(tid)
    assert earlier == previous
    assert latest["verification_status"] == "verified"
    changes = {(c["detail"], c["before"], c["after"]) for c in latest["changes"]}
    assert changes == {("approved", "failed", None), ("revised", None, "passed")}


def test_unlinked_legacy_work_task_migrates_without_inventing_evidence(test_db):
    # Reproduce the old Work table and row before running the new migration.
    with longterm._conn() as db:
        db.execute("""CREATE TABLE work_tasks (
            id INTEGER PRIMARY KEY, project_id INTEGER, area TEXT, title TEXT,
            notes TEXT, due TEXT, priority INTEGER, status TEXT, waiting_on TEXT,
            apex_run TEXT, apex_state TEXT, apex_summary TEXT, apex_folder TEXT,
            apex_cost REAL, created REAL, updated REAL, done_at REAL,
            apex_engine TEXT, apex_ok INTEGER)""")
        db.execute("""INSERT INTO work_tasks (id, area, title, status, created, updated)
                      VALUES (41, 'personal', 'Read report', 'done', 1, 2)""")
    work.init_db()
    work.init_db()
    legacy = work.get_task(41)
    assert legacy["title"] == "Read report" and legacy["status"] == "done"
    assert legacy["goal_id"] is None and work.review_attempts(41) == []


def test_legacy_team_run_is_still_visible_after_a_new_handoff(runner):
    tid = work.add_task(title="Recover historical handoff")["id"]
    rid = f"work_{tid}_1720000000000"
    team.submit({"id": rid, "task": "Draft a report", "roles": ["reviewer"]}, runner.agent)
    runner.finish()
    # Earlier Work versions retained the current Team ID on the task, without
    # a separate row for the attempt or an associated completion goal.
    with longterm._conn() as db:
        db.execute("""UPDATE work_tasks SET apex_run=?, apex_state='done', apex_engine='api',
                      status='review' WHERE id=?""", (rid, tid))
    historic, = work.review_attempts(tid)
    assert historic["run_id"] == rid and historic["verification_status"] == "unverified"
    assert historic["checks"] == []
    work.give_to_apex(tid, runner.agent)
    runner.finish()
    latest, previous = work.review_attempts(tid)
    assert previous == historic and latest["previous_run_id"] == rid


def test_refused_or_cleared_goal_preserves_the_previous_review(runner):
    tid = work.add_task(title="Confirm result")["id"]
    goal = goal_with(("manual", "Read result", ""))
    first = work.give_to_apex(tid, runner.agent, goal_id=goal)
    original_file = Path(first["apex_folder"]) / "previous-draft.md"
    original_file.write_text("First attempt", encoding="utf-8")
    runner.finish()
    original, = work.review_attempts(tid)
    for options in [{"goal_id": goal + 100}, {"goal_id": 2**64}, {"goal_id": goal, "engine": "claude"}]:
        with pytest.raises(work.WorkError):
            work.give_to_apex(tid, runner.agent, **options)
        assert work.get_task(tid)["goal_id"] == goal
        assert work.review_attempts(tid) == [original] and not runner.pending

    task = work.give_to_apex(tid, runner.agent, goal_id=None)
    assert task["goal_id"] is None
    assert work.files_of(task) == []
    assert original_file.read_text(encoding="utf-8") == "First attempt"
    runner.finish()
    latest, previous = work.review_attempts(tid)
    assert previous == original and latest["previous_run_id"] == original["run_id"]
    assert latest["verification_status"] == "unverified" and latest["checks"] == []


def test_old_review_cannot_retry_or_mark_a_newer_attempt_done(runner):
    tid = work.add_task(title="Review an attachment")["id"]
    goal = goal_with(("manual", "Inspect the attachment", ""))
    first = work.give_to_apex(tid, runner.agent, goal_id=goal, expected_run_id=None)
    runner.finish()
    first_review = work.review_attempts(tid)
    calls = list(runner.calls)
    # A repeat of the initial request can arrive after the worker finished.
    with pytest.raises(work.ReviewConflict):
        work.give_to_apex(tid, runner.agent, goal_id=goal, expected_run_id=None)
    assert work.review_attempts(tid) == first_review and not runner.pending
    assert runner.calls == calls

    previous_id = first["apex_run"]
    second = work.give_to_apex(tid, runner.agent, expected_run_id=previous_id)
    runner.finish()
    current_review = work.review_attempts(tid)
    assert [a["run_id"] for a in current_review] == [second["apex_run"], previous_id]
    calls = list(runner.calls)
    with pytest.raises(work.ReviewConflict):
        work.give_to_apex(tid, runner.agent, expected_run_id=previous_id)
    with pytest.raises(work.ReviewConflict):
        work.update_task(tid, status="done", expected_run_id=previous_id)
    assert work.review_attempts(tid) == current_review and not runner.pending
    assert runner.calls == calls and work.get_task(tid)["status"] == "review"
    assert work.update_task(tid, status="done", expected_run_id=second["apex_run"])["status"] == "done"


def test_restart_during_handoff_never_fabricates_a_pass_or_replays_the_task(runner, monkeypatch):
    tid = work.add_task(title="Check prepared file")["id"]
    goal = goal_with(("file_exists", "result.txt", ""))
    task = work.give_to_apex(tid, runner.agent, goal_id=goal)
    Path(task["apex_folder"], "result.txt").write_text("Already there", encoding="utf-8")
    runner.pending.clear()  # Simulate a process exit before the queued worker started.
    monkeypatch.setattr(team, "_active", {})
    monkeypatch.setattr(team, "_ready", None)
    work.sync_apex()
    attempt, = work.review_attempts(tid)
    assert attempt["status"] == "interrupted"
    assert attempt["verification_status"] == "unknown"
    assert [c["status"] for c in attempt["checks"]] == ["unknown"]
    assert work.get_task(tid)["status"] == "todo" and runner.calls == []
    assert verification.history(goal) == []


def test_interruption_between_checks_keeps_the_observed_result(runner, monkeypatch):
    tid = work.add_task(title="Check two deliverables")["id"]
    goal = goal_with(("file_exists", "first.txt", ""), ("file_exists", "second.txt", ""))
    task = work.give_to_apex(tid, runner.agent, goal_id=goal)
    Path(task["apex_folder"], "first.txt").write_text("Ready", encoding="utf-8")
    check_file = verification._check_work_file

    def check_and_stop(workspace, kind, spec, detail):
        result = check_file(workspace, kind, spec, detail)
        assert team.stop(task["apex_run"])
        return result

    monkeypatch.setattr(verification, "_check_work_file", check_and_stop)
    runner.finish()
    attempt, = work.review_attempts(tid)
    assert attempt["status"] == "interrupted" and attempt["verification_status"] == "unknown"
    assert [c["status"] for c in attempt["checks"]] == ["passed", "unknown"]
    assert all(c["evidence"] for c in attempt["checks"])


def test_simultaneous_handoffs_and_review_refreshes_record_one_attempt(runner):
    tid = work.add_task(title="Check concurrency")["id"]
    goal = goal_with(("contains", "report.md", "approved"))
    workers = 8
    ready = Barrier(workers)

    def give(_):
        ready.wait(timeout=10)
        try:
            return work.give_to_apex(tid, runner.agent, goal_id=goal)["apex_run"]
        except work.WorkError:
            return None

    with ThreadPoolExecutor(max_workers=workers) as pool:
        accepted = [rid for rid in pool.map(give, range(workers)) if rid]
    assert len(accepted) == 1 and len(runner.pending) == 1
    target, args = runner.pending.popleft()
    target(*args)
    ready = Barrier(workers)

    def refresh(_):
        ready.wait(timeout=10)
        work.sync_apex()
        return work.review_attempts(tid)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        snapshots = list(pool.map(refresh, range(workers)))
    attempt, = snapshots[0]
    assert attempt["run_id"] == accepted[0] and attempt["verification_status"] == "failed"
    assert all(snapshot == [attempt] for snapshot in snapshots)
    assert verification.history(goal) == []
