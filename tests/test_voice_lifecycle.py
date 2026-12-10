"""Speech startup and capture tests without a model or audio hardware."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
import queue
import sys
import threading
import time
from types import SimpleNamespace

import numpy as np
import pytest

import config
from voice import stt, tts, wake


def test_concurrent_first_transcriptions_share_one_model(monkeypatch):
    callers = 16
    ready = threading.Barrier(callers)

    def load(*args, **kwargs):
        time.sleep(0.02)  # Stand in for loading weights while other callers arrive.
        return object()

    def first_call():
        ready.wait(timeout=5)
        return stt._get_model()

    monkeypatch.setattr(stt, "_model", None)
    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=load))
    with ThreadPoolExecutor(max_workers=callers) as pool:
        futures = [pool.submit(first_call) for _ in range(callers)]
        models = [future.result() for future in futures]
    assert all(model is models[0] for model in models)


@pytest.mark.parametrize("failure", ["engine", "watcher_start", "watcher_stop"])
def test_speaking_status_clears_when_setup_or_teardown_fails(monkeypatch, failure):
    def unavailable(*args, **kwargs):
        assert tts.is_speaking()
        raise RuntimeError(failure)

    monkeypatch.setattr(config, "TTS_ENGINE", "pyttsx3")
    monkeypatch.setattr(tts, "_speaking", threading.Event())
    monkeypatch.setattr(tts, "_get_pyttsx3", unavailable if failure == "engine" else object)
    monkeypatch.setattr(tts, "_speak_pyttsx3", lambda text: None)
    monkeypatch.setattr(tts.interrupt_mod, "start_listening_for_interrupt",
                        unavailable if failure == "watcher_start" else lambda **kwargs: unavailable)
    with pytest.raises(RuntimeError, match=failure):
        tts.speak("Hello.")
    assert not tts.is_speaking()


def test_wake_listener_resumes_after_empty_capture_window(monkeypatch):
    listener = wake.WakeWordListener(window_seconds=0.1)
    frames = iter([None, np.ones((1600, 1), dtype=np.float32)])

    def get(timeout):
        frame = next(frames)
        if frame is None:
            raise queue.Empty
        return frame

    def transcribe(audio, **kwargs):
        assert audio.shape == (1600,)
        return [SimpleNamespace(text="Hey Apex")], None

    heard = []

    def on_wake(text):
        heard.append(text)
        listener._stop.set()

    listener._on_wake = on_wake
    monkeypatch.setattr(wake, "queue", SimpleNamespace(Queue=lambda: SimpleNamespace(get=get), Empty=queue.Empty))
    monkeypatch.setitem(sys.modules, "sounddevice", SimpleNamespace(InputStream=lambda **kwargs: nullcontext()))
    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(
        WhisperModel=lambda *args, **kwargs: SimpleNamespace(transcribe=transcribe)))
    listener._run()
    assert heard == ["hey apex"]
