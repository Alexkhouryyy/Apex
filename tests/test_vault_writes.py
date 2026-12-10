"""Durability of Markdown memory and vault updates from parallel Apex workers."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

import text_file
from agent import longterm, vault


@pytest.fixture
def profile(tmp_path, monkeypatch):
    root = tmp_path / "vault"
    memory = root / "Memory"
    monkeypatch.setattr(vault, "VAULT_DIR", root)
    monkeypatch.setattr(longterm, "_APEX_MEMORY_DIR", memory)
    monkeypatch.setattr(longterm, "_MEMORY_FILE", memory / "APEX_MEMORY.md")
    monkeypatch.setattr(longterm, "_USER_FILE", memory / "APEX_USER.md")
    monkeypatch.setattr(vault, "_after_write", lambda path: None)
    monkeypatch.setattr(vault.config, "MEMORY_WRITE_APPROVAL", False)
    return root


def test_concurrent_updates_survive_on_disk(profile):
    entries = [f"entry-{i:03d}" for i in range(48)]

    def write(entry):
        longterm.save_memory_entry("memory", "add", entry)
        vault.append_note("Shared", entry)
        vault.append_daily(entry)

    with ThreadPoolExecutor(max_workers=8) as workers:
        list(workers.map(write, entries))
    memory = longterm.load_memory_files()["memory"].split(" § ")
    assert sorted(memory) == entries
    for path in (profile / "Notes" / "Shared.md", vault.daily_note_path()):
        saved = path.read_text(encoding="utf-8")
        assert saved.count("source: apex") == 1
        assert all(saved.count(entry) == 1 for entry in entries)


@pytest.mark.parametrize("target,limit", [("memory", 2200), ("user", 1375)])
def test_oversized_add_preserves_previous_memory(profile, target, limit):
    original = "a" * limit
    assert longterm.save_memory_entry(target, "add", original).startswith("Added")
    assert longterm.save_memory_entry(target, "add", "b" * (limit + 1)).startswith("Too long")
    assert longterm.load_memory_files()[target] == original
    assert longterm.save_memory_entry(target, "add", "newer").startswith("Added")
    assert longterm.load_memory_files()[target] == "newer"


def test_note_update_preserves_windows_frontmatter(profile):
    vault.write_note("Shared", "original", tags=["retained"])
    path = profile / "Notes" / "Shared.md"
    path.write_bytes(path.read_text(encoding="utf-8").replace("\n", "\r\n").encode("utf-8"))
    vault.write_note("Shared", "updated")
    vault.append_note("Shared", "last")
    saved = path.read_text(encoding="utf-8")
    assert "  - retained\n" in saved
    assert saved.endswith("updated\n\nlast\n")
    assert b"\r\r\n" not in path.read_bytes()


def test_parallel_startup_migrates_each_legacy_memory_file_once(profile, monkeypatch):
    home = profile.parent / "old-home"
    old = home / ".apex" / "memory"
    old.mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    for name in ("APEX_MEMORY.md", "APEX_USER.md"):
        (old / name).write_bytes("Owner’s notes".encode("cp1252"))
    with ThreadPoolExecutor(max_workers=6) as workers:
        results = list(workers.map(lambda _: vault.init_vault(), range(12)))
    assert sum("migrated:" in result for result in results) == 1
    assert longterm.load_memory_files() == {"memory": "Owner’s notes", "user": "Owner’s notes"}


def test_windows_sharing_violation_retries_only_the_rename(tmp_path, monkeypatch):
    path = tmp_path / "open.md"
    path.write_text("original", encoding="utf-8")
    attempts = []
    replace = Path.replace

    def locked_once(self, target):
        attempts.append(self)
        if len(attempts) == 1:
            error = PermissionError("sharing violation")
            error.winerror = 32
            raise error
        return replace(self, target)

    monkeypatch.setattr(Path, "replace", locked_once)
    text_file.replace_text(path, "new")
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    assert path.read_text(encoding="utf-8") == "new"


def test_failed_replace_leaves_original_and_cleans_temp(tmp_path, monkeypatch):
    path = tmp_path / "note.md"
    path.write_text("original", encoding="utf-8")

    def fail_replace(self, target):
        raise OSError("replacement failed")

    monkeypatch.setattr(Path, "replace", fail_replace)
    with pytest.raises(OSError, match="replacement failed"):
        text_file.replace_text(path, "edited")
    assert path.read_text(encoding="utf-8") == "original"
    assert list(tmp_path.iterdir()) == [path]
