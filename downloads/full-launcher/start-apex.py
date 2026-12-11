"""Update an existing Windows Apex checkout and open the full Apex dashboard."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import webbrowser
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener


HERE = Path(__file__).resolve().parent


def apex_folder(path):
    return (path / "Apex.bat").is_file() and (path / "dashboard" / "server.py").is_file()


def choose_folder():
    home = Path.home()
    guesses = [Path.cwd(), HERE, HERE.parent, home / "Apex", home / "Desktop" / "Apex",
               home / "Documents" / "GitHub" / "Apex", home / "source" / "repos" / "Apex"]
    for path in dict.fromkeys(guesses):
        if apex_folder(path) and input(f"Use your existing Apex at {path}? [Y/n] ").strip().lower() in ("", "y", "yes"):
            return path.resolve()
    print("Select the folder containing the Apex.bat you normally use.")
    try:
        import tkinter as tk
        from tkinter.filedialog import askdirectory
        window = tk.Tk()
        window.withdraw()
        try:
            folder = askdirectory(parent=window, title="Select your existing Apex folder", mustexist=True)
        finally:
            window.destroy()
    except (ImportError, RuntimeError):
        folder = ""
    except Exception as exc:
        if exc.__class__.__name__ != "TclError":
            raise
        folder = ""
    if not folder:
        folder = input("Paste the full path to your existing Apex folder, or Enter to exit: ").strip().strip('"')
    if not folder or not apex_folder(Path(folder)):
        raise ValueError("An existing Apex folder containing Apex.bat is required.")
    return Path(folder).resolve()


def git(folder, *args, check=True):
    return subprocess.run(["git", "-C", str(folder), *args], capture_output=True,
                          text=True, errors="replace", check=check)


def official(url):
    return re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)Alexkhouryyy/Apex(?:\.git)?/?",
                        url.strip(), flags=re.IGNORECASE) is not None


def update(folder):
    if not (folder / ".git").exists():
        raise ValueError("Select your existing Git installation of Apex to update it. "
                         "For a separately extracted source ZIP, open Apex.bat in that folder.")
    if not shutil.which("git"):
        raise ValueError("Git for Windows is needed to update this existing checkout.")
    if not official(git(folder, "remote", "get-url", "origin").stdout):
        raise ValueError("This checkout's origin does not identify github.com/Alexkhouryyy/Apex.")
    if git(folder, "rev-parse", "--abbrev-ref", "HEAD").stdout.strip() != "main":
        raise ValueError("Select your main Apex checkout. The launcher leaves other branches in place.")
    old = git(folder, "rev-parse", "HEAD").stdout.strip()
    print("Checking the official main branch on GitHub...")
    git(folder, "fetch", "--no-tags", "origin", "refs/heads/main")
    new = git(folder, "rev-parse", "FETCH_HEAD").stdout.strip()
    if old != new:
        if git(folder, "status", "--porcelain").stdout.strip():
            raise ValueError("Local edits are present. Save them through your normal Git workflow, then rerun.")
        if git(folder, "merge-base", "--is-ancestor", old, new, check=False).returncode != 0:
            raise ValueError("Local main cannot fast-forward to GitHub main. Your checkout was left in place.")
        git(folder, "merge", "--ff-only", new)
    print("Apex main is at " + new[:9] + ".")
    return old != new


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def dashboard_port(folder):
    value = os.getenv("DASHBOARD_PORT")
    envfile = folder / ".env"
    if value is None and envfile.is_file():
        data = envfile.read_bytes()
        encoding = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
        matches = re.findall(r"""(?m)^\s*(?:export\s+)?DASHBOARD_PORT\s*=\s*["']?(\d+)["']?\s*(?:#.*)?$""",
                             data.decode(encoding, errors="replace"))
        value = matches[-1] if matches else None
    port = int(value or 7860)
    if not 1 <= port <= 65535:
        raise ValueError("The configured dashboard port must be between 1 and 65535.")
    return port


def health(port):
    try:
        with build_opener(ProxyHandler({}), LocalOnly()).open(f"http://127.0.0.1:{port}/health", timeout=3) as response:
            body = json.loads(response.read(32768))
    except HTTPError:
        raise ValueError(f"The service on port {port} did not return Apex's health endpoint.") from None
    except URLError:
        return None
    if not isinstance(body, dict) or body.get("service") != "apex":
        raise ValueError(f"The service on port {port} did not identify itself as Apex.")
    return body


def connect(folder, port, changed, previous):
    url = f"http://127.0.0.1:{port}/"
    if previous and changed:
        print("After your current tasks finish, choose Updates > Restart Apex in the dashboard.")
        print(url, flush=True)
        webbrowser.open(url)
        input("Press Enter here once you have restarted Apex: ")
    started = bool(changed and previous)
    while True:
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            info = health(port)
            if info and info.get("agent_ready"):
                if not (changed and previous and info.get("pid") == previous.get("pid")):
                    return
            if not info and not started:
                print("Starting Apex in its own window. Leave that window open.", flush=True)
                subprocess.Popen([os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", "Apex.bat"],
                                 cwd=folder, creationflags=subprocess.CREATE_NEW_CONSOLE)
                started = True
            time.sleep(2)
        print("Still waiting. Check the Apex console for setup, sign-in or restart instructions.")
        if input("Press Enter to keep waiting, or Q to quit: ").strip():
            raise ValueError("Launcher closed.")


def main():
    if os.name != "nt":
        raise ValueError("Open this launcher on the Windows PC where you installed Apex.")
    folder = choose_folder()
    port = dashboard_port(folder)
    previous = health(port)
    changed = update(folder)
    connect(folder, port, changed, previous)
    url = f"http://127.0.0.1:{port}/"
    print("Full Apex dashboard ready:", url, flush=True)
    webbrowser.open(url)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError as exc:
        sys.exit(f"Git could not complete {exc.cmd[3]}. Check the checkout and GitHub connection, then try again.")
    except (OSError, ValueError, EOFError, KeyboardInterrupt) as exc:
        sys.exit(str(exc) or "Stopped.")
