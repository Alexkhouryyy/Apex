"""Check the configured model or guide a first-run Windows launch."""
import argparse
import os
from getpass import getpass
from pathlib import Path

from env_file import env_values
from scripts.set_env_key import EnvWriteRefused, set_keys

_PLACEHOLDERS = {"your_key_here", "your_openai_key_here", "your_gemini_key_here"}


def _has_key(value: str) -> bool:
    return bool(value.strip()) and value.strip() not in _PLACEHOLDERS


def setup(env_path: Path, *, check_only: bool = False) -> bool:
    settings = {**env_values(env_path), **os.environ}
    from agent.provider import PROVIDER_KEY_NAMES, provider_for
    model = settings.get("AGENT_MODEL")
    provider = provider_for(model) if model else "anthropic"
    key_name = PROVIDER_KEY_NAMES[provider]
    if not key_name or _has_key(settings.get(key_name, "")):
        return True
    # The Windows launcher also supports intentionally keyless subscription setup.
    subscription = settings.get("SUBSCRIPTION_ENABLED", "").strip().lower()
    if provider == "anthropic" and settings.get(key_name) == "" and subscription in {"true", "1", "yes", "on"}:
        return True
    if check_only:
        print(f"Configure {key_name} for {model or 'the default Claude model'}, "
              "or select another model with AGENT_MODEL in .env.")
        return False

    changes = {}
    if not model:
        if _has_key(settings.get("DEEPSEEK_API_KEY", "")):
            set_keys(env_path, {"AGENT_MODEL": "deepseek-flash"})
            return True
        print("Choose a model provider for Apex:\n"
              "  1  DeepSeek   - https://platform.deepseek.com/api_keys\n"
              "  2  Anthropic  - https://console.anthropic.com/settings/keys\n"
              "  3  OpenAI     - https://platform.openai.com/api-keys")
        choices = {"1": ("deepseek", "deepseek-flash"), "2": ("anthropic", None),
                   "3": ("openai", "gpt-4o-mini")}
        choice = input("Type 1, 2 or 3 and press Enter: ").strip()
        while choice not in choices:
            choice = input("Type 1 for DeepSeek, 2 for Anthropic or 3 for OpenAI: ").strip()
        provider, selected_model = choices[choice]
        key_name = PROVIDER_KEY_NAMES[provider]
        if selected_model:
            changes["AGENT_MODEL"] = selected_model
        if _has_key(settings.get(key_name, "")):
            set_keys(env_path, changes)
            return True
    key = getpass(f"Paste {key_name} (hidden) and press Enter: ").strip()
    while not _has_key(key):
        key = getpass(f"A real {key_name} is required. Paste it and press Enter: ").strip()
    changes[key_name] = key
    set_keys(env_path, changes)
    return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check settings without editing or prompting")
    args = parser.parse_args()
    try:
        if not setup(Path(".env"), check_only=args.check):
            raise SystemExit(1)
    except (EnvWriteRefused, OSError, EOFError) as exc:
        raise SystemExit(f"Model setup could not finish: {exc}") from None
