"""Local dashboard for the Work browser test, with a deterministic model."""
import json
import os
from functools import partial
from pathlib import Path
import socket
import sys
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.run_tests import test_environment


def main(scratch, token):
    settings = test_environment(scratch, dict(os.environ))
    os.environ.clear()
    os.environ.update(settings)

    import config
    import uvicorn
    from agent import goals, longterm, provider, verification, work, work_engines
    from dashboard import server

    longterm.init_db()
    goals.init_db()
    verification.init_db()
    work.WORK_DIR = scratch / "work"
    config.DASHBOARD_TOKEN = token
    # No real model, account or plan CLI is needed. The real Team runner
    # records the response and evaluates the two file checks independently.
    provider.get_client = lambda model: SimpleNamespace(messages=SimpleNamespace(create=partial(reply, scratch)))
    work_engines.binary = lambda engine: None
    server._agent_ref = SimpleNamespace(_model=config.AGENT_MODEL, _all_tools=lambda: [])

    task = work.add_task(title="Prepare release notes")
    draft = scratch / "model-output.md"
    draft.write_text("# Release notes\nDraft for review.\n", encoding="utf-8")
    goals.set_goal("Release notes acceptance")
    goal_id = goals.list_goals()[0]["id"]
    verification.add_contract(goal_id, "file_exists", "release.md")
    verification.add_contract(goal_id, "contains", "release.md", "Ready for publication")
    goals.set_goal("Editorial approval")
    editorial = next(g for g in goals.list_goals() if g["title"] == "Editorial approval")
    verification.add_contract(editorial["id"], "manual", "Editor sign-off")
    goals.set_goal("Goal without checks")

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        details = {"port": listener.getsockname()[1], "taskId": task["id"], "goalId": goal_id, "draft": str(draft)}
        ready = scratch / "server.json"
        staging = ready.with_suffix(".tmp")
        staging.write_text(json.dumps(details), encoding="utf-8")
        staging.replace(ready)
        uvicorn.Server(uvicorn.Config(server.app, log_level="warning")).run(sockets=[listener])


def reply(scratch, **kwargs):
    prompt = json.loads(kwargs["messages"][0]["content"])
    if "deliverable_folder" in prompt:
        destination = Path(prompt["deliverable_folder"]).resolve()
        if not destination.is_relative_to((scratch / "work").resolve()):
            raise ValueError("Fixture deliverables must stay in the disposable Work folder")
        (destination / "release.md").write_bytes((scratch / "model-output.md").read_bytes())
    return SimpleNamespace(
        content=[SimpleNamespace(type="text", text="Release notes are ready for owner review.")],
        usage=SimpleNamespace(input_tokens=8, output_tokens=8), stop_reason="end_turn",
    )


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2])
