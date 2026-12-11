"""A session-only OpenAI credential for the production Apex Work walkthrough."""
from contextlib import contextmanager
import getpass
import os
from pathlib import Path
import socket
import sys
import threading
import time
import warnings

import work_retry

MODEL = "gpt-4o-mini"


def read_key():
    if not sys.stdin.isatty():
        raise ValueError("Open Start-Apex-OpenAI.cmd in a Windows console for hidden key entry.")
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        key = getpass.getpass("Paste your OpenAI API key here (hidden), then press Enter: ").strip()
    if not key.startswith("sk-") or not key.isascii() or not key.isprintable() or " " in key:
        raise ValueError("That does not look like an OpenAI API key. Reopen the launcher to try again.")
    return key


@contextmanager
def private_api_errors():
    # Team saves provider exceptions in its durable run history. Exclude response bodies,
    # including any portion of an invalid credential echoed by the upstream API.
    from openai import APIError
    from openai.resources.chat.completions import Completions
    create = Completions.create

    def guarded(client, *args, **kwargs):
        try:
            return create(client, *args, **kwargs)
        except APIError as exc:
            status = getattr(exc, "status_code", None)
            advice = {401: "Check the key you pasted.", 403: "Check the project permissions.",
                      404: "Check model access for this project.",
                      429: "Check your project's billing and rate limits."}.get(status, "Check your connection and project.")
            raise RuntimeError(f"OpenAI request failed ({status or 'connection'}). {advice}") from None

    Completions.create = guarded
    try:
        yield
    finally:
        Completions.create = create


def run():
    sys.path.insert(0, str(Path.cwd()))
    import config
    import uvicorn
    from agent import schema
    from agent.core import AgentCore
    from dashboard import server

    port = config.DASHBOARD_PORT
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        while True:
            try:
                listener.bind(("127.0.0.1", port))
                break
            except OSError as exc:
                if exc.errno not in (98, 48, 10048, 10013):
                    raise
                print(f"Port {port} is in use. Finish any active Apex task, then quit the existing Apex console.")
                if input("Press Enter to check again, or Q to cancel: ").strip():
                    return
        listener.listen(128)
        print("This session uses OpenAI gpt-4o-mini for the Work task and tool reviews.")
        print("Your key is entered on this PC and held in memory for this launcher session.")
        config.OPENAI_API_KEY = read_key()
        try:
            # These settings apply only to this process. Keep existing .env and OS credentials intact.
            config.AGENT_MODEL = config.PROACTIVE_MODEL = config.SAFETY_REVIEW_MODEL = MODEL
            os.environ["OPENAI_BASE_URL"] = "https://api.openai.com/v1"
            if schema.init_all():
                raise RuntimeError("Apex could not initialize its database. Check the startup messages.")
            # Attach the normal tool runner for explicit Work handoffs only.
            # set_agent also resumes unrelated missions and scheduled Work.
            server._agent_ref = AgentCore()
            host = uvicorn.Server(uvicorn.Config(server.app, log_level="warning", access_log=False))
            thread = threading.Thread(target=host.run, kwargs={"sockets": [listener]}, daemon=True)
            thread.start()
            try:
                deadline = time.monotonic() + 45
                while thread.is_alive() and not host.started and time.monotonic() < deadline:
                    time.sleep(.1)
                if not host.started:
                    raise RuntimeError("The local Work dashboard did not start.")
                with private_api_errors():
                    work_retry.walkthrough()
                input("Press Enter when you have finished viewing the Work board to end this session. ")
            finally:
                host.should_exit = True
                thread.join(timeout=8)
        finally:
            config.OPENAI_API_KEY = ""


if __name__ == "__main__":
    try:
        run()
    except (KeyboardInterrupt, EOFError):
        sys.exit("Session closed. Open Work to inspect any submitted attempt.")
    except (OSError, RuntimeError, ValueError, ImportError, work_retry.RequestError,
            work_retry.sqlite3.Error, work_retry.http.client.HTTPException, getpass.GetPassWarning) as exc:
        sys.exit(f"Stopped: {exc}")
