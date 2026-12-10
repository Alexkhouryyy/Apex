"""Set one key in .env without touching anything else.

Apex.bat used to write the key with `>".env" echo KEY=value`, and a single `>`
truncates the file. Anyone whose .env still carried a `your_key_here` placeholder
on some *other* line — the state you get by copying .env.example — lost the whole
file: DASHBOARD_TOKEN, VAPID_PRIVATE_KEY, Telegram tokens, all of it. The VAPID
private key in particular cannot be recovered; push subscriptions die with it.

Doing the edit in Python rather than batch also means it can be tested, which the
`>` could not be.

Usage:  python scripts/set_env_key.py ANTHROPIC_API_KEY sk-ant-...
        python scripts/set_env_key.py KEY VALUE --env path/to/.env
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

if not __package__:  # Direct CLI invocation, including from another directory.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from agent.state_lock import writer

# A key must look like a shell/env identifier. Anything else cannot be read back
# by dotenv anyway, so writing it would be a silent no-op.
_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class EnvWriteRefused(ValueError):
    """The write was refused because it would have corrupted or hijacked .env."""


def _validate(key: str, value: str) -> None:
    if not isinstance(key, str) or not _KEY_RE.match(key or ""):
        raise EnvWriteRefused(f"{key!r} is not a valid environment variable name")
    if not isinstance(value, str):
        raise EnvWriteRefused("value must be text")
    if "\n" in value or "\r" in value:
        raise EnvWriteRefused(
            "a line break in the value would write a second assignment, not a "
            "multi-line value")
    if "\x00" in value:
        raise EnvWriteRefused("a NUL byte cannot go in .env")


def _decode(raw: bytes) -> str:
    # Read strictly before replacing anything. Windows Notepad and PowerShell
    # can save the whole file as UTF-16 or ANSI even if most values are ASCII.
    try:
        if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
            original = raw.decode("utf-16")
        else:
            try:
                original = raw.decode("utf-8-sig")
            except UnicodeDecodeError:
                original = raw.decode("cp1252")
    except UnicodeDecodeError as exc:
        raise EnvWriteRefused("Cannot decode .env. Save it as UTF-8 and retry.") from exc
    if "\0" in original:
        raise EnvWriteRefused(".env contains mixed encodings or NUL bytes. Save it as UTF-8 and retry.")

    return original


def set_keys(env_path: Path, settings: dict[str, str]) -> dict[str, str]:
    """Serialize read, backup and publish across launchers and dashboard writers."""
    for key, value in settings.items():
        _validate(key, value)
    with writer(env_path):
        return _write_keys(env_path, settings)


def _write_keys(env_path: Path, settings: dict[str, str]) -> dict[str, str]:
    target = env_path.resolve()
    try:
        # Require the same write access as an in-place edit before replacing
        # the backup. On POSIX, rename alone only checks the directory.
        with target.open("r+b") as current:
            raw = current.read()
    except FileNotFoundError:
        raw = None
    original = _decode(raw) if raw is not None else ""
    newline = "\r\n" if "\r\n" in original else "\n"
    replaced = set()
    lines = []
    for line in original.splitlines():
        key = line.partition("=")[0].strip()
        if key not in settings:
            lines.append(line)
        elif key not in replaced:
            lines.append(f"{key}={settings[key]}")
            replaced.add(key)
    lines.extend(f"{key}={value}" for key, value in settings.items() if key not in replaced)

    # Stage in the same directory so an interrupted write leaves .env intact.
    fd, name = tempfile.mkstemp(dir=target.parent, prefix=f"{target.name}.")
    staged = Path(name)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write((newline.join(lines) + newline).encode("utf-8"))
        if raw is not None:
            shutil.copymode(target, staged)
            shutil.copy2(target, env_path.with_suffix(env_path.suffix + ".bak"))
        os.replace(staged, target)
    finally:
        staged.unlink(missing_ok=True)
    if raw is None:
        return dict.fromkeys(settings, "created")
    return {key: "updated" if key in replaced else "added" for key in settings}


def set_key(env_path: Path, key: str, value: str) -> str:
    """Insert or replace one setting, collapsing duplicate assignments."""
    return set_keys(env_path, {key: value})[key]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Set one key in a .env file")
    ap.add_argument("key")
    ap.add_argument("value")
    ap.add_argument("--env", default=".env")
    args = ap.parse_args(argv)

    if not args.value.strip():
        print("[env] refusing to write an empty value", file=sys.stderr)
        return 1

    try:
        what = set_key(Path(args.env), args.key, args.value.strip())
    except EnvWriteRefused as e:
        print(f"[env] refusing to write {args.key}: {e}", file=sys.stderr)
        return 1
    print(f"[env] {args.key} {what} in {args.env}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
