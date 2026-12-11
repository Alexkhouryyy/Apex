"""Setting the API key must not destroy the rest of .env.

Apex.bat wrote the key with `>".env" echo KEY=value`. A single `>` truncates.
The condition that triggered it was "the file contains the string
`your_key_here`" — which is exactly the state of a .env freshly copied from
.env.example, so the first-run path could delete a fully configured file.

What goes missing is not recoverable by re-typing: VAPID_PRIVATE_KEY cannot be
regenerated without invalidating every push subscription already issued, and
DASHBOARD_TOKEN and channel tokens are user-chosen secrets.

Moving the edit into Python is also what makes it testable; `>` was not.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import set_env_key  # noqa: E402

FULL_ENV = (
    "ANTHROPIC_API_KEY=your_key_here\n"
    "DASHBOARD_TOKEN=test-dashboard-token\n"
    "VAPID_PUBLIC_KEY=test-vapid-public-key\n"
    "VAPID_PRIVATE_KEY=test-vapid-private-key\n"
    "TELEGRAM_BOT_TOKEN=123456:ABC\n"
    "# a comment\n"
    "OPENAI_API_KEY=your_openai_key_here\n"
)


def test_replacing_the_key_preserves_every_other_line(tmp_path):
    """The regression, stated directly."""
    env = tmp_path / ".env"
    env.write_text(FULL_ENV)

    set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-ant-real")

    text = env.read_text()
    assert "ANTHROPIC_API_KEY=sk-ant-real" in text
    assert "your_key_here" not in text
    for survivor in ("DASHBOARD_TOKEN=test-dashboard-token",
                     "VAPID_PRIVATE_KEY=test-vapid-private-key",
                     "VAPID_PUBLIC_KEY=test-vapid-public-key",
                     "TELEGRAM_BOT_TOKEN=123456:ABC",
                     "# a comment",
                     "OPENAI_API_KEY=your_openai_key_here"):
        assert survivor in text, f"lost {survivor!r}"


def test_a_backup_is_left_behind(tmp_path):
    env = tmp_path / ".env"
    env.write_text(FULL_ENV)
    set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-ant-real")
    assert (tmp_path / ".env.bak").read_text() == FULL_ENV


def test_missing_file_is_created(tmp_path):
    env = tmp_path / ".env"
    assert set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-ant-real") == "created"
    assert env.read_text() == "ANTHROPIC_API_KEY=sk-ant-real\n"


def test_absent_key_is_appended_not_substituted(tmp_path):
    env = tmp_path / ".env"
    env.write_text("DASHBOARD_TOKEN=keepme\n")
    assert set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-ant-real") == "added"
    text = env.read_text()
    assert "DASHBOARD_TOKEN=keepme" in text
    assert "ANTHROPIC_API_KEY=sk-ant-real" in text


def test_commented_out_key_is_left_alone(tmp_path):
    """`#ANTHROPIC_API_KEY=` is a comment, not the setting."""
    env = tmp_path / ".env"
    env.write_text("#ANTHROPIC_API_KEY=old-commented\nDASHBOARD_TOKEN=x\n")
    set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-new")
    text = env.read_text()
    assert "#ANTHROPIC_API_KEY=old-commented" in text
    assert "ANTHROPIC_API_KEY=sk-new" in text


def test_similarly_named_keys_are_not_clobbered(tmp_path):
    env = tmp_path / ".env"
    env.write_text("ANTHROPIC_API_KEY_BACKUP=other\nANTHROPIC_API_KEY=old\n")
    set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-new")
    text = env.read_text()
    assert "ANTHROPIC_API_KEY_BACKUP=other" in text
    assert "ANTHROPIC_API_KEY=sk-new" in text


def test_duplicate_assignments_collapse_to_one(tmp_path):
    """A second assignment further down wins at load time, so leaving it would
    make the file disagree with itself."""
    env = tmp_path / ".env"
    env.write_text("ANTHROPIC_API_KEY=first\nDASHBOARD_TOKEN=x\nANTHROPIC_API_KEY=second\n")
    set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-new")
    text = env.read_text()
    assert text.count("ANTHROPIC_API_KEY=") == 1
    assert "sk-new" in text
    assert "DASHBOARD_TOKEN=x" in text


def test_crlf_files_stay_crlf(tmp_path):
    """Windows writes CRLF; rewriting as LF is a whole-file diff for no reason."""
    env = tmp_path / ".env"
    env.write_bytes(b"ANTHROPIC_API_KEY=old\r\nDASHBOARD_TOKEN=x\r\n")
    set_env_key.set_key(env, "ANTHROPIC_API_KEY", "sk-new")
    raw = env.read_bytes()
    assert b"\r\n" in raw
    assert b"\n" not in raw.replace(b"\r\n", b"")


def test_empty_value_is_refused(tmp_path):
    """An empty key would boot Apex into 'ANTHROPIC_API_KEY not set' after
    reporting success."""
    env = tmp_path / ".env"
    env.write_text(FULL_ENV)
    assert set_env_key.main(["ANTHROPIC_API_KEY", "   ", "--env", str(env)]) == 1
    assert env.read_text() == FULL_ENV


@pytest.mark.parametrize("encoding", ["utf-8-sig", "utf-16", "cp1252"])
def test_windows_settings_survive_key_changes(tmp_path, encoding):
    env = tmp_path / ".env"
    original = "VOICEBOX_PROFILE=Céline\r\nANTHROPIC_API_KEY=old\r\n"
    env.write_bytes(original.encode(encoding))
    assert set_env_key.set_key(env, "ANTHROPIC_API_KEY", "new") == "updated"
    assert env.read_bytes().decode("utf-8") == original.replace("=old", "=new")
    assert env.with_suffix(".bak").read_bytes() == original.encode(encoding)


def test_unreadable_settings_survive_key_changes(tmp_path):
    env = tmp_path / ".env"
    original = b"A=1\n" + "B=2\n".encode("utf-16-le")
    env.write_bytes(original)
    with pytest.raises(set_env_key.EnvWriteRefused, match="UTF-8"):
        set_env_key.set_key(env, "A", "other")
    assert env.read_bytes() == original


@pytest.mark.parametrize("launcher", ["Apex.bat", "Apex.ps1"])
def test_windows_launchers_use_shared_model_setup(launcher):
    script = (Path(__file__).resolve().parents[1] / launcher).read_text()
    assert "-m scripts.setup_model_key" in script


@pytest.mark.parametrize("choice,setting", [("1", "DEEPSEEK_API_KEY"), ("2", "ANTHROPIC_API_KEY"), ("3", "OPENAI_API_KEY")])
def test_first_run_preserves_settings_and_does_not_prompt_again(tmp_path, monkeypatch, choice, setting):
    from env_file import env_values
    from scripts import setup_model_key

    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("AGENT_MODEL", raising=False)
    env = tmp_path / ".env"
    original = ("VOICEBOX_PROFILE=Céline\n" + FULL_ENV).encode("utf-16")
    env.write_bytes(original)
    choices, keys = iter(["", choice]), iter(["", "test!key"])
    monkeypatch.setattr("builtins.input", lambda _: next(choices))
    monkeypatch.setattr(setup_model_key, "getpass", lambda _: next(keys))
    setup_model_key.setup(env)
    setup_model_key.setup(env)
    settings = env_values(env)
    assert settings[setting] == "test!key"
    if choice == "1":
        assert settings["AGENT_MODEL"] == "deepseek-flash"
    if choice == "3":
        assert settings["AGENT_MODEL"] == "gpt-4o-mini"
    assert settings["VOICEBOX_PROFILE"] == "Céline"
    assert settings["DASHBOARD_TOKEN"] == "test-dashboard-token"
    assert settings["VAPID_PRIVATE_KEY"] == "test-vapid-private-key"
    assert env.with_suffix(".bak").read_bytes() == original


@pytest.mark.parametrize("model,key,value", [
    ("ollama/llama3.2", "DEEPSEEK_API_KEY", ""),
    ("gpt-4o", "OPENAI_API_KEY", "real-test-key"),
    ("gemini-2.5-flash", "GEMINI_API_KEY", "real-test-key"),
    ("claude-opus-5", "ANTHROPIC_API_KEY", "real-test-key"),
])
def test_configured_model_needs_no_first_run_prompt(tmp_path, monkeypatch, model, key, value):
    from scripts import setup_model_key
    for name in ("AGENT_MODEL", key):
        monkeypatch.delenv(name, raising=False)
    env = tmp_path / ".env"
    original = f"AGENT_MODEL={model}\n{key}={value}\n"
    env.write_text(original)
    assert setup_model_key.setup(env, check_only=True)
    assert setup_model_key.setup(env)
    assert env.read_text() == original and not env.with_suffix(".bak").exists()


def test_empty_anthropic_key_only_skips_setup_for_subscription(tmp_path, monkeypatch):
    from scripts import setup_model_key
    for name in ("AGENT_MODEL", "ANTHROPIC_API_KEY", "SUBSCRIPTION_ENABLED"):
        monkeypatch.delenv(name, raising=False)
    env = tmp_path / ".env"
    env.write_text("ANTHROPIC_API_KEY=\n")
    assert not setup_model_key.setup(env, check_only=True)
    with env.open("a") as stream:
        stream.write("SUBSCRIPTION_ENABLED=true\n")
    assert setup_model_key.setup(env, check_only=True)


def test_explicit_model_with_template_key_gets_its_own_prompt(tmp_path, monkeypatch):
    from scripts import setup_model_key
    monkeypatch.delenv("AGENT_MODEL", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    env = tmp_path / ".env"
    template = "AGENT_MODEL=gemini-2.5-flash\nGEMINI_API_KEY=your_gemini_key_here\n"
    env.write_text(template)
    assert not setup_model_key.setup(env, check_only=True)
    assert env.read_text() == template

    def enter_key(prompt):
        assert "GEMINI_API_KEY" in prompt
        return "test-only"

    monkeypatch.setattr(setup_model_key, "getpass", enter_key)
    setup_model_key.setup(env)
    assert env.read_text() == "AGENT_MODEL=gemini-2.5-flash\nGEMINI_API_KEY=test-only\n"


def test_failed_provider_change_leaves_original_settings(tmp_path, monkeypatch):
    env = tmp_path / ".env"
    original = FULL_ENV.encode("utf-16")
    env.write_bytes(original)

    def fail(source, target):
        raise OSError("disk full")

    monkeypatch.setattr(set_env_key.os, "replace", fail)
    with pytest.raises(OSError, match="disk full"):
        set_env_key.set_keys(env, {"AGENT_MODEL": "deepseek-flash", "DEEPSEEK_API_KEY": "test"})
    assert env.read_bytes() == env.with_suffix(".bak").read_bytes() == original
    assert set(tmp_path.iterdir()) == {env, env.with_suffix(".bak"), env.with_suffix(".write.lock")}


def test_read_only_settings_and_existing_backup_survive(tmp_path):
    import os

    env = tmp_path / ".env"
    env.write_bytes(b"MODEL=old\n")
    backup = env.with_suffix(".bak")
    backup.write_bytes(b"MODEL=previous\n")
    env.chmod(0o444)
    try:
        if os.access(env, os.W_OK):
            pytest.skip("Current user can write read-only files")
        with pytest.raises(PermissionError):
            set_env_key.set_key(env, "MODEL", "new")
        assert env.read_bytes() == b"MODEL=old\n"
        assert backup.read_bytes() == b"MODEL=previous\n"
    finally:
        env.chmod(0o644)


def test_concurrent_settings_edits_preserve_every_change(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from env_file import env_values

    env = tmp_path / ".env"
    env.write_text("EXISTING=keep\n")
    barrier = Barrier(12)

    def update(index):
        barrier.wait(timeout=10)
        set_env_key.set_key(env, f"FIELD_{index}", str(index))

    with ThreadPoolExecutor(max_workers=12) as pool:
        list(pool.map(update, range(12)))
    assert env_values(env) == {"EXISTING": "keep", **{f"FIELD_{i}": str(i) for i in range(12)}}


def test_batch_files_reach_windows_with_crlf():
    """cmd.exe misreads labels, and so `goto`, in LF-only batch files — and a
    GitHub ZIP or a clone without autocrlf would hand it LF."""
    attrs = (Path(__file__).resolve().parent.parent / ".gitattributes").read_text()
    for pattern in ("*.bat text eol=crlf", "*.cmd text eol=crlf"):
        assert pattern in attrs


def test_first_run_openai_uses_inherited_key_without_copying_it(tmp_path, monkeypatch):
    from env_file import env_values
    from scripts import setup_model_key
    for name in ("ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "AGENT_MODEL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "test-process-key")
    env = tmp_path / ".env"
    monkeypatch.setattr("builtins.input", lambda _: "3")
    assert setup_model_key.setup(env)
    assert env_values(env) == {"AGENT_MODEL": "gpt-4o-mini"}
    assert setup_model_key.setup(env, check_only=True)
