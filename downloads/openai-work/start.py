"""Update an existing Windows Apex checkout and open its local Work walkthrough."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


HERE = Path(__file__).resolve().parent
FEATURE = "165ad768a8047ad1c69cf8a282e6813ef8334301"


def apex_folder(path):
    return (path / "Apex.bat").is_file() and (path / "dashboard" / "work.py").is_file()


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
        if not (folder / "agent" / "work_review.py").is_file():
            raise ValueError("This older source ZIP has no Git checkout to update. Get current main from "
                             "https://github.com/Alexkhouryyy/Apex and keep the existing folder and settings.")
        print("This is a source copy. The local Work review files are present. Its revision cannot be verified via Git.")
        return False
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
    if git(folder, "merge-base", "--is-ancestor", FEATURE, "HEAD", check=False).returncode != 0:
        raise ValueError("The checked-out main does not include the Work review update.")
    print("Apex main is at " + new[:9] + ".")
    return old != new


def main():
    if os.name != "nt":
        raise ValueError("Open this launcher on your Windows PC.")
    folder = choose_folder()
    update(folder)
    python = folder / ".venv" / "Scripts" / "python.exe"
    if not python.exists():
        print("Setting up the Apex Python environment before asking for a key.")
        subprocess.run([sys.executable, "-m", "venv", str(folder / ".venv")], check=True)
    dependencies = subprocess.run([str(python), "-c", "import openai, anthropic, uvicorn, fastapi; from agent.core import AgentCore"],
                                  cwd=folder, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if dependencies.returncode:
        print("Installing Apex dependencies before asking for a key.")
        subprocess.run([str(python), "-m", "pip", "install", "-r", str(folder / "requirements.txt")],
                       cwd=folder, check=True)
    return subprocess.run([str(python), "-X", "utf8", str(HERE / "openai_retry.py")], cwd=folder).returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError as exc:
        sys.exit(f"Setup command failed (exit {exc.returncode}). Check your Git or Python installation.")
    except (OSError, ValueError, EOFError, KeyboardInterrupt) as exc:
        sys.exit(str(exc) or "Stopped.")
