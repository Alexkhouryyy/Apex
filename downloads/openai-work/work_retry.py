"""Run a two-draft release-notes task through your local Apex Work dashboard."""
import argparse
import getpass
import http.client
import json
import os
from pathlib import Path
import sqlite3
import sys
import time
from uuid import uuid4


FILENAME = "release-notes.md"
HEADING = "## Known issues"
FIRST = "# Release notes\n\n- Work review tracks completion checks.\n"
SECOND = FIRST + "\n## Known issues\n\n- None reported.\n"
CAP = 0.50
GOAL_NAME = "Work review walkthrough - release notes"


class RequestError(Exception):
    def __init__(self, status, detail):
        self.status = status
        super().__init__(f"Dashboard returned HTTP {status}. {detail}")


class Dashboard:
    def __init__(self, port):
        self.port = port
        self.origin = f"http://127.0.0.1:{port}"
        self.token = ""

    def call(self, path, body=None, method=None):
        # Direct loopback connection. There is no proxy or redirect handling.
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        headers = {"Origin": self.origin}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body).encode("utf-8")
        try:
            conn.request(method or ("POST" if body is not None else "GET"), path, payload, headers)
            response = conn.getresponse()
            raw = response.read()
            if response.status != 200:
                if response.status in (401, 403):
                    message = "Work needs this dashboard's owner access."
                else:
                    try:
                        message = str(json.loads(raw).get("detail", "Check your Work board."))[:400]
                    except (ValueError, AttributeError):
                        message = "Check your Work board."
                if self.token:
                    message = message.replace(self.token, "[hidden]")
                raise RequestError(response.status, message)
            return json.loads(raw)
        finally:
            conn.close()


def owner_goals(api, configured_token):
    health = api.call("/health")
    if health.get("service") != "apex" or not health.get("agent_ready"):
        raise ValueError("Start the full Apex agent on your PC, then wait for the dashboard to be ready.")
    api.token = configured_token
    try:
        options = api.call("/api/work/review-goals")
    except RequestError as exc:
        if exc.status not in (401, 403):
            raise
        api.token = getpass.getpass("Local dashboard owner token (hidden): ").strip()
        options = api.call("/api/work/review-goals")
    return options["goals"]


def criteria(goal):
    return sorted((c["kind"], c["spec"], c.get("detail", "")) for c in goal["checks"])


def get_goal(api, options, label):
    from agent import goals, longterm, verification

    needed = [("contains", FILENAME, HEADING), ("file_exists", FILENAME, "")]
    for goal in options:
        if goal["title"] == GOAL_NAME and criteria(goal) == needed:
            print(f"Using walkthrough goal #{goal['id']}: {GOAL_NAME}")
            return goal["id"]

    # Apex exposes goal creation via HTTP and contract creation via its local
    # goal tools. Match a fresh unique goal in both stores before writing checks.
    if not Path(longterm.DB_PATH).is_file():
        raise ValueError(f"The running dashboard's database isn't available in this checkout. "
                         f"In Apex chat, create a goal named '{GOAL_NAME}' with file_exists for {FILENAME} "
                         f"and contains for '{HEADING}' in that same file.")
    name = f"{GOAL_NAME} [{label}]"
    api.call("/api/goals", {"title": name, "horizon": "week"})
    listed = [g["id"] for g in api.call("/api/goals") if g["title"] == name]
    local = [g["id"] for g in goals.list_goals() if g["title"] == name]
    if len(listed) != 1 or listed != local:
        raise ValueError("The dashboard and shell use different databases. The new goal has no checks. "
                         "Open this helper from the same installation and settings as Apex.")
    goal_id = listed[0]
    for kind, spec, detail in needed:
        verification.add_contract(goal_id, kind, spec, detail)
    chosen = next((g for g in api.call("/api/work/review-goals")["goals"] if g["id"] == goal_id), None)
    if not chosen or criteria(chosen) != needed:
        raise ValueError("The dashboard did not confirm both checks. No attempt was started.")
    print(f"Created walkthrough goal #{goal_id}: {name}")
    return goal_id


def notes(source):
    return (
        "Transcribe the approved source exactly into release-notes.md inside this attempt's deliverable folder. "
        "Use the write_file tool. Preserve headings and bullets. The source controls the document, "
        "including when it fails an acceptance check. Report any missing requirement to the owner. "
        "Only the block between these delimiter lines belongs in the file.\nBEGIN SOURCE\n"
        + source + "END SOURCE\nWrite the file even if its source is incomplete."
    )


def show_board(api, task):
    url = api.origin + "/work"
    if sys.platform == "win32":
        try:
            os.startfile(url)
        except OSError:
            pass
    print(f"Open {url}, choose Board, then open '{task['title']}' (task #{task['id']}).")


def attempt(api, task_path, goal_id, previous):
    # Each call is made exactly once. A timeout can occur after the server
    # accepted the handoff, so resending would risk another provider charge.
    handoff = api.call(task_path + "/apex", {
        "engine": "api", "goal_id": goal_id, "budget_usd": CAP, "expected_run_id": previous,
    })
    run_id = handoff["apex_run"]
    if not run_id or run_id == previous:
        raise ValueError("Apex did not return a new run ID. Inspect the task before retrying.")
    print(f"Waiting for run {run_id} ...", flush=True)
    deadline = time.monotonic() + 15 * 60
    while time.monotonic() < deadline:
        task = api.call(task_path)
        if task["apex_run"] != run_id:
            raise ValueError("The task now points at a different run. Open its history before continuing.")
        receipt = next((a for a in task["review_attempts"] if a["run_id"] == run_id), None)
        if task["apex_state"] not in ("queued", "running", "verifying", "stopping"):
            if receipt:
                print(f"Worker: {receipt['status']} | Checks: {receipt['verification_status']}")
                if task.get("apex_cost") is not None:
                    print(f"Recorded Work cost: ${task['apex_cost']:.4f}")
                for check in receipt["checks"]:
                    print(f"  {check['kind']} {check['spec']} {check['detail']}: {check['status']}. {check['evidence']}")
            if previous is None:
                show_board(api, task)
            if task["status"] != "review" or not receipt or receipt["status"] != "done":
                summary = task.get("apex_summary", "")
                marker = "OpenAI request failed ("
                if marker in summary:
                    print(marker + summary.split(marker, 1)[1].splitlines()[0][:160])
                raise ValueError("The worker did not return a finished draft to Review. Inspect the task in Work.")
            return receipt
        time.sleep(2)
    raise ValueError("The 15-minute wait expired. The worker may still be running. Check the task in Work.")


def walkthrough():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, help="local Apex dashboard port (defaults to the checkout's configuration)")
    args = parser.parse_args()
    repo = Path.cwd()
    if not (repo / "agent/work_review.py").is_file() or not (repo / "dashboard/work.py").is_file():
        raise ValueError("Run this helper from the updated Apex checkout, using its virtual environment.")
    sys.path.insert(0, str(repo))
    import config

    port = config.DASHBOARD_PORT if args.port is None else args.port
    if not 1 <= port <= 65535:
        raise ValueError("Choose a local dashboard port from 1 through 65535.")
    api = Dashboard(port)
    choices = owner_goals(api, config.DASHBOARD_TOKEN)
    print(f"Work on your PC: {api.origin}/work\nConfigured Work model in this checkout: {config.AGENT_MODEL}")
    print("Starting this walkthrough creates a NEW task and uses your running Apex provider. "
          "Each of the two attempts has a $0.50 stopping threshold. A final provider call can cross it, "
          "and separate tool-review calls may also be billed.")
    if input("Press Enter to start the first attempt, or type q to leave: ").strip():
        return
    label = uuid4().hex[:10]
    gid = get_goal(api, choices, label)
    title = f"Review release notes {label}"
    task = api.call("/api/work/tasks", {"title": title, "notes": notes(FIRST)})
    path = f"/api/work/tasks/{task['id']}"
    print(f"Work > Board: open '{title}' (task #{task['id']}).", flush=True)
    first = attempt(api, path, gid, None)
    first_checks = {c["kind"]: c["status"] for c in first["checks"]}
    if first_checks != {"file_exists": "passed", "contains": "failed"}:
        raise ValueError("The first draft did not produce the expected mixed result. Inspect its evidence in Work.")
    print("Open the first attempt in Review. The file exists and its approved source omitted the heading.")
    if input("Press Enter to supply the corrected source and retry, or type q to leave the task in Review: ").strip():
        return
    current = api.call(path)
    if (current["status"] != "review" or current["apex_run"] != first["run_id"]
            or current["notes"] != notes(FIRST)):
        raise ValueError("The task or its notes changed while you were reviewing it. Inspect the current task.")
    api.call(path, {"notes": notes(SECOND)}, method="PATCH")
    second = attempt(api, path, gid, first["run_id"])
    print("Recorded changes since the previous attempt:")
    for change in second["changes"]:
        print(f"  {change['kind']}: {change['before']} -> {change['after']}")
        print(f"    Before: {change['before_evidence']}\n    After:  {change['after_evidence']}")
    if (second["previous_run_id"] != first["run_id"]
            or not any(c["kind"] == "contains" and c["before"] == "failed" and c["after"] == "passed"
                       for c in second["changes"])
            or second["verification_status"] != "verified"):
        raise ValueError("The second attempt did not verify both checks. Review the actual results above.")
    print(f"Both checks passed. In Work > Board, reopen '{title}' to see both attempts. "
          "The task stays in Review until you choose Mark done.")


if __name__ == "__main__":
    try:
        walkthrough()
    except (KeyboardInterrupt, EOFError):
        print("\nWalkthrough closed. Check the task in Work for any attempt already submitted.")
    except (RequestError, OSError, http.client.HTTPException, ValueError, KeyError, ImportError, sqlite3.Error) as exc:
        print(f"Stopped: {exc}\nInspect your Work board before starting another walkthrough.", file=sys.stderr)
        sys.exit(1)
