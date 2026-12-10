"""Multi-provider LLM adapter.

Makes an OpenAI client look like an Anthropic client so AgentCore can
swap providers by changing self._model without touching any other code.
"""
from __future__ import annotations
import json
import os
import threading
import time
from typing import Any
from agent.apocalypse import OfflineUnavailable
from agent.incident_replay import boundary


# Google's OpenAI-compatible endpoint — lets the OpenAI SDK talk to Gemini.
GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"
# DeepSeek's, likewise. Adding a provider is this small precisely because
# OpenAIAdapter already exists: base_url, a key, and a name prefix.
DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1"


def provider_for(model: str) -> str:
    """Return 'anthropic', 'openai', 'gemini', 'deepseek' or 'ollama'.

    `ollama/deepseek-r1` is a LOCAL model that happens to be named after
    DeepSeek, and it must keep routing to the daemon on your own machine rather
    than to DeepSeek's API — for anyone running local models precisely to keep
    data local, getting that wrong is a silent leak.

    What makes it safe is the `ollama/` PREFIX, not the order of these checks:
    "ollama/deepseek-r1" does not start with "deepseek", so it cannot match the
    branch below wherever that branch sits. An earlier version of this docstring
    claimed the ordering was load-bearing; reverting the order to prove it
    showed the test still passed, which is how the claim was found to be wrong.

    The test stays, because the PROPERTY is worth pinning even though this
    particular mechanism makes it hard to break. A future prefix that does
    overlap would have ordering that matters.
    """
    if model.startswith("claude"):
        return "anthropic"
    if model.startswith("gemini"):
        return "gemini"
    if model.startswith("ollama/"):
        return "ollama"
    if model.startswith("deepseek"):
        return "deepseek"
    return "openai"


OPENAI_PICKER_MODELS = {"gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"}

KNOWN_MODELS = {
    # Anthropic — current generation. Model IDs are complete as written; never
    # append a date suffix (`claude-sonnet-5`, not `claude-sonnet-5-2026...`).
    "claude-opus-5",                       # default: 1M context, $5/$25
    "claude-fable-5",                      # most capable, $10/$50
    "claude-sonnet-5",
    "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-haiku-4-5-20251001",           # legacy alias, kept so old .env files boot
    *OPENAI_PICKER_MODELS,
    # Older IDs remain valid for existing configurations.
    "gpt-5.1", "gpt-5", "gpt-5-mini",
    "gpt-4o", "gpt-4o-mini",
    "gpt-4-turbo",
    "o3", "o3-mini", "o4-mini",
    # Google Gemini
    "gemini-3-pro", "gemini-3-flash",
    "gemini-2.5-pro", "gemini-2.5-flash",
    "gemini-2.0-flash",
    # DeepSeek — OpenAI-compatible API, addressed by its bare name.
    "deepseek-flash", "deepseek-chat", "deepseek-reasoner",
    # Ollama local — any model pulled with `ollama pull <name>`; use ollama/ prefix.
    # These are the most common; any other pulled model works the same way.
    "ollama/llama3.2", "ollama/llama3.1", "ollama/llama3",
    "ollama/mistral", "ollama/mistral-nemo",
    "ollama/qwen2.5", "ollama/qwen2.5-coder",
    "ollama/phi4", "ollama/gemma3",
    "ollama/deepseek-r1",
}

# Providers ship models faster than this file gets edited, and being unable to
# use one until someone patches a set literal is a bad trade. EXTRA_MODELS is the
# escape hatch: `EXTRA_MODELS=gpt-6,gemini-4-pro` in .env and they are selectable
# immediately. Unpriced remote models have unknown cost and require pricing
# when spend caps are enabled — see config.MODEL_PRICING.
KNOWN_MODELS |= {
    m.strip() for m in os.getenv("EXTRA_MODELS", "").split(",") if m.strip()
}


# ── Per-model request capabilities ────────────────────────────────────────────
# Claude 4.7 and later removed two request parameters outright. Sending either is
# a 400, not a warning, so this has to be decided per model rather than globally:
#
#   thinking={"type": "enabled", "budget_tokens": N}  ->  400
#   temperature / top_p / top_k                       ->  400
#
# Adaptive thinking replaces the fixed budget: the model decides how much to
# think. Depth is steered with output_config.effort instead of a token count.

_ADAPTIVE_ONLY = {
    "claude-fable-5", "claude-opus-5", "claude-sonnet-5",
    "claude-opus-4-8", "claude-opus-4-7",
}
# 4.6 accepts adaptive thinking too, but still allows sampling parameters.
_ADAPTIVE_OK = _ADAPTIVE_ONLY | {"claude-opus-4-6", "claude-sonnet-4-6"}


def thinking_params(model: str, budget: int | None = None) -> dict | None:
    """The `thinking` value this model accepts, or None if it takes none.

    Callers must omit the key entirely when this returns None — passing
    `thinking=None` is not the same as not passing it.
    """
    if provider_for(model) != "anthropic":
        return None
    if model in _ADAPTIVE_OK:
        return {"type": "adaptive"}
    if budget:
        return {"type": "enabled", "budget_tokens": int(budget)}
    return None


def supports_sampling(model: str) -> bool:
    """Whether temperature/top_p/top_k may be sent. Removed on Claude 4.7+."""
    if provider_for(model) != "anthropic":
        return True
    return model not in _ADAPTIVE_ONLY


# ── Anthropic-compatible response objects ─────────────────────────────────────

class _Usage:
    __slots__ = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")

    def __init__(self, inp: int, out: int, cache_read: int = 0):
        self.input_tokens = inp
        self.output_tokens = out
        self.cache_read_input_tokens = cache_read
        self.cache_creation_input_tokens = 0


class _TextBlock(dict):
    """Dict-subclass so it works both as an object (block.text) and a dict (block.get('text'))."""

    def __init__(self, text: str):
        super().__init__(type="text", text=text)

    @property
    def type(self) -> str:
        return self["type"]

    @property
    def text(self) -> str:
        return self["text"]


class _ToolUseBlock(dict):
    """Dict-subclass so it works both as an object (block.name) and a dict (block.get('name'))."""

    def __init__(self, id_: str, name: str, input_: dict):
        super().__init__(type="tool_use", id=id_, name=name, input=input_)

    @property
    def type(self) -> str:
        return self["type"]

    @property
    def id(self) -> str:
        return self["id"]

    @property
    def name(self) -> str:
        return self["name"]

    @property
    def input(self) -> dict:
        return self["input"]


class _FakeMessage:
    __slots__ = ("content", "stop_reason", "usage")

    def __init__(self, content: list, stop_reason: str, usage: _Usage | None):
        self.content = content
        self.stop_reason = stop_reason
        self.usage = usage


class _TextDelta:
    __slots__ = ("type", "text")

    def __init__(self, text: str):
        self.type = "text_delta"
        self.text = text


class _Event:
    __slots__ = ("type", "delta")

    def __init__(self, text: str):
        self.type = "content_block_delta"
        self.delta = _TextDelta(text)


# ── Format translation helpers ────────────────────────────────────────────────

def _system_str(system) -> str:
    if isinstance(system, str):
        return system
    if isinstance(system, list):
        parts = [
            b.get("text", "") if isinstance(b, dict) else getattr(b, "text", "")
            for b in system
            if (isinstance(b, dict) and b.get("type") == "text")
            or (not isinstance(b, dict) and getattr(b, "type", "") == "text")
        ]
        return "\n\n".join(p for p in parts if p)
    return ""


def _translate_tools(tools: list) -> list:
    out = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        schema = {k: v for k, v in t.get("input_schema", {}).items() if k != "cache_control"}
        out.append({
            "type": "function",
            "function": {
                "name": t.get("name", ""),
                "description": t.get("description", ""),
                "parameters": schema,
            },
        })
    return out


def _bt(b) -> str:
    return b.get("type", "") if isinstance(b, dict) else getattr(b, "type", "")


def _bget(b, key: str, default=None):
    return b.get(key, default) if isinstance(b, dict) else getattr(b, key, default)


def _translate_messages(messages: list) -> list:
    """Convert Anthropic-format message list to OpenAI-format."""
    result: list[dict] = []

    for msg in messages:
        role = _bget(msg, "role", "")
        content = _bget(msg, "content", [])

        if isinstance(content, str):
            result.append({"role": role, "content": content})
            continue

        if not isinstance(content, list):
            continue

        if role == "user":
            tool_results = [b for b in content if _bt(b) == "tool_result"]
            other = [b for b in content if _bt(b) != "tool_result"]

            # Tool results become role=tool messages
            for tr in tool_results:
                tr_content = _bget(tr, "content", "")
                if isinstance(tr_content, list):
                    tr_content = " ".join(
                        _bget(c, "text", "") for c in tr_content if _bt(c) == "text"
                    )
                result.append({
                    "role": "tool",
                    "tool_call_id": _bget(tr, "tool_use_id", ""),
                    "content": str(tr_content),
                })

            if other:
                parts = []
                for b in other:
                    bt = _bt(b)
                    if bt == "text":
                        parts.append({"type": "text", "text": _bget(b, "text", "")})
                    elif bt == "image":
                        src = _bget(b, "source", {})
                        if isinstance(src, dict):
                            if src.get("type") == "base64":
                                url = f"data:{src.get('media_type','image/jpeg')};base64,{src.get('data','')}"
                                parts.append({"type": "image_url", "image_url": {"url": url, "detail": "low"}})
                            elif src.get("type") == "url":
                                parts.append({"type": "image_url", "image_url": {"url": src.get("url", "")}})
                if len(parts) == 1 and parts[0].get("type") == "text":
                    result.append({"role": "user", "content": parts[0]["text"]})
                elif parts:
                    result.append({"role": "user", "content": parts})

        elif role == "assistant":
            texts = [_bget(b, "text", "") for b in content if _bt(b) == "text"]
            tool_uses = [b for b in content if _bt(b) == "tool_use"]

            out_msg: dict[str, Any] = {
                "role": "assistant",
                # Ollama rejects null content without tool calls. Older empty
                # replies can remain in memory after an interrupted generation.
                "content": " ".join(texts).strip() or (None if tool_uses else ""),
            }
            if tool_uses:
                out_msg["tool_calls"] = [
                    {
                        "id": _bget(tu, "id", ""),
                        "type": "function",
                        "function": {
                            "name": _bget(tu, "name", ""),
                            "arguments": json.dumps(_bget(tu, "input", {})),
                        },
                    }
                    for tu in tool_uses
                ]
            result.append(out_msg)

    return result


def _translate_kwargs(kwargs: dict) -> dict:
    """Anthropic messages.create kwargs → OpenAI chat.completions.create kwargs."""
    out: dict = {}
    out["model"] = kwargs.get("model", "gpt-4o")
    if out["model"] == "deepseek-v4.1-flash":
        out["model"] = "deepseek-flash"
    limit_field = "max_completion_tokens" if out["model"].startswith(("gpt-5", "gpt-6")) else "max_tokens"
    out[limit_field] = kwargs.get("max_tokens", 4096)
    # V4.1 Flash defaults to thinking, which requires replaying reasoning_content
    # on every tool turn. This adapter stores portable text/tool history only.
    if out["model"] == "deepseek-flash":
        out["extra_body"] = {"thinking": {"type": "disabled"}}

    msgs: list = []
    sys_str = _system_str(kwargs.get("system", ""))
    if sys_str:
        msgs.append({"role": "system", "content": sys_str})
    msgs.extend(_translate_messages(kwargs.get("messages", [])))
    out["messages"] = msgs

    tools = kwargs.get("tools")
    if tools:
        translated = _translate_tools(tools)
        if translated:
            out["tools"] = translated
            out["tool_choice"] = "auto"

    return out


class LocalResponseIncomplete(OfflineUnavailable):
    """No final local answer; never save a reasoning-only response as a reply."""


def _require_local_answer(content: list, limited: bool) -> None:
    if content:
        return
    if limited:
        raise LocalResponseIncomplete(
            "The local model reached its reply limit before producing an answer. "
            "Ask it to handle one part of the question at a time.")
    raise LocalResponseIncomplete(
        "The local model returned no final answer. Try asking for one part of the question at a time.")


def _wrap_usage(usage) -> _Usage | None:
    if usage is None:
        return None
    prompt = getattr(usage, "prompt_tokens", None)
    completion = getattr(usage, "completion_tokens", None)
    details = getattr(usage, "prompt_tokens_details", None)
    cached = getattr(details, "cached_tokens", 0) or getattr(usage, "prompt_cache_hit_tokens", 0) or 0
    if not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0
               for v in (prompt, completion, cached)) or cached > prompt:
        return None
    return _Usage(prompt - cached, completion, cached)


def _wrap_response(resp, *, local: bool = False) -> _FakeMessage:
    choice = resp.choices[0] if resp.choices else None
    content: list = []
    limited = bool(choice and getattr(choice, "finish_reason", None) == "length")
    stop_reason = "max_tokens" if limited else "end_turn"

    if choice:
        m = choice.message
        if m.content and m.content.strip():
            content.append(_TextBlock(m.content.strip()))
        if getattr(m, "tool_calls", None):
            for tc in m.tool_calls:
                try:
                    inp = json.loads(tc.function.arguments or "{}")
                except json.JSONDecodeError:
                    inp = {}
                content.append(_ToolUseBlock(tc.id, tc.function.name, inp))
            stop_reason = "tool_use"

    if local:
        _require_local_answer(content, limited)

    usage_obj = getattr(resp, "usage", None)
    return _FakeMessage(
        content,
        stop_reason,
        _wrap_usage(usage_obj),
    )


# ── Streaming ─────────────────────────────────────────────────────────────────

class _OpenAIStream:
    """Context manager yielding Anthropic-compatible events from an OpenAI stream."""

    def __init__(self, oai_client, kwargs: dict, *, local: bool = False):
        self._oai = oai_client
        self._kwargs = kwargs
        self._local = local
        self._final: _FakeMessage | None = None
        self._started = False
        self._response = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        close = getattr(self._response, "close", None)
        if callable(close):
            close()

    def __iter__(self):
        if self._started:
            raise RuntimeError("An OpenAI stream cannot be requested twice.")
        self._started = True
        acc_text = ""
        tool_acc: dict[int, dict] = {}
        usage = None
        limited = False

        stream_kwargs = {**self._kwargs, "stream": True, "stream_options": {"include_usage": True}}
        resp = self._oai.chat.completions.create(**stream_kwargs)
        self._response = resp

        for chunk in resp:
            if getattr(chunk, "usage", None) is not None:
                usage = _wrap_usage(chunk.usage)

            if not chunk.choices:
                continue

            limited = limited or getattr(chunk.choices[0], "finish_reason", None) == "length"
            delta = chunk.choices[0].delta

            if delta.content:
                acc_text += delta.content
                yield _Event(delta.content)

            if getattr(delta, "tool_calls", None):
                for tc in delta.tool_calls:
                    idx = tc.index
                    if idx not in tool_acc:
                        tool_acc[idx] = {"id": "", "name": "", "args": ""}
                    if tc.id:
                        tool_acc[idx]["id"] = tc.id
                    fn = getattr(tc, "function", None)
                    if fn:
                        if fn.name:
                            tool_acc[idx]["name"] += fn.name
                        if fn.arguments:
                            tool_acc[idx]["args"] += fn.arguments

        blocks: list = []
        if acc_text.strip():
            blocks.append(_TextBlock(acc_text.strip()))
        for idx in sorted(tool_acc):
            tc = tool_acc[idx]
            try:
                inp = json.loads(tc["args"] or "{}")
            except json.JSONDecodeError:
                inp = {}
            blocks.append(_ToolUseBlock(tc["id"], tc["name"], inp))

        if self._local:
            _require_local_answer(blocks, limited)
        reason = "tool_use" if tool_acc else ("max_tokens" if limited else "end_turn")
        self._final = _FakeMessage(blocks, reason, usage)

    def get_final_message(self) -> _FakeMessage:
        if self._final is None:
            if self._started:
                raise RuntimeError("The OpenAI stream is incomplete; final usage is unavailable.")
            for _ in self:
                pass
        return self._final


# ── Adapter ───────────────────────────────────────────────────────────────────

class _Messages:
    def __init__(self, oai_client, strip_prefix: str = ""):
        self._oai = oai_client
        self._strip = strip_prefix

    def _prep(self, kwargs: dict) -> dict:
        from agent import apocalypse
        if apocalypse.enabled():
            apocalypse.verify_model(kwargs.get('model', ''), str(self._oai.base_url))
        kw = _translate_kwargs(kwargs)
        if self._strip and kw.get("model", "").startswith(self._strip):
            kw["model"] = kw["model"][len(self._strip):]
        return kw

    def create(self, **kwargs) -> _FakeMessage:
        return _wrap_response(self._oai.chat.completions.create(**self._prep(kwargs)),
                              local=self._strip == "ollama/")

    def stream(self, **kwargs) -> _OpenAIStream:
        return _OpenAIStream(self._oai, self._prep(kwargs), local=self._strip == "ollama/")


class OpenAIAdapter:
    """Drop-in replacement for anthropic.Anthropic() inside AgentCore.

    Works for OpenAI, Google Gemini, and Ollama — all expose an
    OpenAI-compatible endpoint; only base_url, key, and optional prefix differ.
    """

    def __init__(self, api_key: str, base_url: str | None = None, strip_prefix: str = ""):
        from openai import OpenAI, Timeout
        # The SDK default is a 600-second read timeout: on a bad connection one
        # turn could hang for many minutes holding the turn. Cloud providers get
        # 10 s to connect and 90 s of silence; the local model (Ollama, often on
        # a laptop CPU) keeps the long limit.
        local = strip_prefix == "ollama/"
        limits = dict(timeout=Timeout(600.0 if local else 90.0, connect=10.0), max_retries=2)
        self._oai = (OpenAI(api_key=api_key, base_url=base_url, **limits) if base_url
                     else OpenAI(api_key=api_key, **limits))
        self.messages = _Messages(self._oai, strip_prefix=strip_prefix)


# Which config key each provider needs. One mapping so that adding a provider
# updates get_client's error message, the discovery path, and the test fixture
# at once — a hand-maintained list in each of those is how `main.py` and
# `resident.py` drifted by twelve modules.
PROVIDER_KEY_NAMES = {
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "ollama": "",                 # local daemon, no key
}


class MissingProviderKey(RuntimeError):
    """Raised instead of letting the SDK name the wrong environment variable."""


def _provider_base_url(provider_name: str) -> str | None:
    import config
    if provider_name == "deepseek":
        return getattr(config, "DEEPSEEK_BASE_URL", "") or DEEPSEEK_BASE_URL
    if provider_name == "ollama":
        return config.OLLAMA_BASE_URL
    if provider_name == "gemini":
        return GEMINI_BASE_URL
    return None


def get_client(model: str):
    """Return a provider client (Anthropic SDK or OpenAIAdapter) for a model."""
    import config
    from agent import apocalypse
    if apocalypse.enabled():
        apocalypse.verify_model(model, config.OLLAMA_BASE_URL)
    p = provider_for(model)

    # Check the key BEFORE constructing anything. The OpenAI SDK raises
    # "Missing credentials ... set the OPENAI_API_KEY environment variable",
    # which for a DeepSeek or Gemini model names a variable that would not help
    # — an error that sends someone to set the wrong thing is worse than one
    # that says nothing.
    key_name = PROVIDER_KEY_NAMES.get(p, "")
    if key_name and not getattr(config, key_name, ""):
        raise MissingProviderKey(
            f"{model} needs {key_name}, which is not set.\n"
            f"  -> python scripts/set_env_key.py {key_name} <your key>")
    if p == "anthropic":
        import anthropic
        return anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY, max_retries=config.API_MAX_RETRIES)
    if p in ("gemini", "deepseek"):
        return OpenAIAdapter(getattr(config, key_name), base_url=_provider_base_url(p))
    if p == "ollama":
        # Ollama exposes an OpenAI-compatible API; no real key needed.
        # strip_prefix removes "ollama/" so the model name reaches Ollama correctly.
        return OpenAIAdapter("ollama", base_url=_provider_base_url(p), strip_prefix="ollama/")
    return OpenAIAdapter(config.OPENAI_API_KEY)


# ── Live model discovery ──────────────────────────────────────────────────────
# KNOWN_MODELS is a hand-written list, and hand-written lists of other people's
# product names go stale — this one sat on claude-opus-4-7 and gpt-4o long after
# both were superseded. Every provider publishes what it actually serves, so ask
# instead of guessing: a model string invented from memory is a 404, and an
# invented price silently breaks the budget cap.

# Catalogue requests can arrive together from multiple dashboard clients. Each
# provider has an independent lock so one slow endpoint only delays its readers.
_DISCOVERY_LOCKS = {name: threading.Lock() for name in PROVIDER_KEY_NAMES}
_DISCOVERED: dict[tuple[str, str | None], tuple[float, set[str]]] = {}
DISCOVERY_TTL_S = 3600.0
DISCOVERY_RETRY_S = 5.0


def discover(provider_name: str, force: bool = False) -> set[str]:
    """Return the provider's advertised model IDs, or an empty set on failure."""
    import config
    from agent import apocalypse

    if apocalypse.enabled() and provider_name != "ollama":
        return set()
    if provider_name not in PROVIDER_KEY_NAMES:
        return set()
    key = "ollama" if provider_name == "ollama" else getattr(config, PROVIDER_KEY_NAMES[provider_name])
    if not key:
        return set()

    base_url = _provider_base_url(provider_name)
    cache_key = (provider_name, base_url)
    with _DISCOVERY_LOCKS[provider_name]:
        cached = _DISCOVERED.get(cache_key)
        if cached and not force and time.monotonic() < cached[0]:
            return cached[1].copy()
        try:
            found = _fetch_model_ids(provider_name, key, base_url)
            ttl = DISCOVERY_TTL_S
        except Exception:
            if cached and time.monotonic() < cached[0]:
                return set()  # A failed refresh leaves the still-valid entry intact.
            # Keep a temporarily unavailable provider from serially retrying
            # once for every waiting reader. An explicit refresh can retry now.
            found = set()
            ttl = DISCOVERY_RETRY_S
        _DISCOVERED[cache_key] = (time.monotonic() + ttl, found)
        return found.copy()


def _fetch_model_ids(provider_name: str, key: str, base_url: str | None) -> set[str]:
    if provider_name == "anthropic":
        from anthropic import Anthropic
        with Anthropic(api_key=key, timeout=5.0, max_retries=0) as client:
            return {m.id for m in client.models.list(limit=100)}

    from openai import OpenAI
    with OpenAI(api_key=key, base_url=base_url, timeout=5.0, max_retries=0) as client:
        ids = {m.id for m in client.models.list().data}
    if provider_name == "ollama":
        return {f"ollama/{model}" for model in ids}
    return {model.removeprefix("models/") for model in ids}


def discover_all(force: bool = False) -> dict[str, set[str]]:
    return {name: discover(name, force) for name in _DISCOVERY_LOCKS}


def is_usable(model: str) -> bool:
    """True if the model is in the curated list, or the provider confirms it.

    This is what lets a model released after this file was written be selected
    without editing code — the provider is the authority on its own catalogue.
    """
    if model in KNOWN_MODELS:
        return True
    return model in discover(provider_for(model))


@boundary("apex.provider_complete")
def complete(model: str, system: str, user: str, max_tokens: int = 2048) -> str:
    """One-shot text completion against any provider. Returns plain text."""
    client = get_client(model)
    from agent import telemetry
    resp = telemetry.create(client, call_site="provider.complete",
        model=model,
        max_tokens=max_tokens,
        system=system,
        messages=[{"role": "user", "content": user}],
    )
    return "".join(
        getattr(b, "text", "") for b in resp.content if getattr(b, "type", "") == "text"
    ).strip()


def stream_complete(model: str, system: str, user: str, max_tokens: int = 2048,
                    on_token=None) -> str:
    """Streaming counterpart to complete(). Returns the full text.

    Works across every provider without branching: the Anthropic SDK yields
    `content_block_delta` events natively, and OpenAIAdapter's _OpenAIStream
    fabricates the same shape for OpenAI, Gemini and Ollama.

    Falls back only when streaming is explicitly unsupported before dispatch.
    A failed paid stream must not silently create another paid request.
    """
    if on_token is None:
        return complete(model, system, user, max_tokens=max_tokens)
    from agent import telemetry

    kwargs = {
        "model": model,
        "max_tokens": max_tokens,
        "system": system,
        "messages": [{"role": "user", "content": user}],
    }
    try:
        client = get_client(model)
        acc = []
        with telemetry.stream(client, call_site="provider.stream_complete", **kwargs) as stream:
            for event in stream:
                if getattr(event, "type", "") != "content_block_delta":
                    continue
                delta = getattr(event, "delta", None)
                if delta is None or getattr(delta, "type", "") != "text_delta":
                    continue
                text = getattr(delta, "text", "")
                if not text:
                    continue
                acc.append(text)
                try:
                    on_token(text)
                except Exception:
                    pass          # a broken consumer must not kill generation
        out = "".join(acc).strip()
        return out
    except telemetry.StreamUnavailable:
        return complete(model, system, user, max_tokens=max_tokens)
