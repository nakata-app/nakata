#!/usr/bin/env python3
"""Regression test: CallbackStop must also release record_vad's main loop."""

import importlib.util
import sys
import tempfile
import types
from pathlib import Path

import numpy as np


class CallbackStop(Exception):
    pass


sleep_calls = 0


class InputStream:
    def __init__(self, **kwargs):
        self.callback = kwargs["callback"]

    def __enter__(self):
        block = np.full((1280, 1), 500, dtype=np.int16)
        for _ in range(4):
            try:
                self.callback(block, len(block), None, None)
            except CallbackStop:
                break
        return self

    def __exit__(self, *_args):
        return False


def fake_sleep(_milliseconds):
    global sleep_calls
    sleep_calls += 1
    if sleep_calls > 2:
        raise RuntimeError("record_vad main loop did not stop")


fake_sd = types.SimpleNamespace(
    CallbackStop=CallbackStop,
    InputStream=InputStream,
    sleep=fake_sleep,
)
sys.modules["sounddevice"] = fake_sd

script = Path(__file__).with_name("voice-vad.py")
spec = importlib.util.spec_from_file_location("voice_vad", script)
module = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(module)

with tempfile.TemporaryDirectory() as directory:
    result = module.record_vad(
        str(Path(directory) / "voice.wav"),
        threshold=200,
        silence_duration=3,
        speech_confirm=0.08,
        max_duration=0.16,
    )

assert result == "ok", result
assert sleep_calls <= 2, sleep_calls
print("test_voice_vad: passed")
