#!/usr/bin/env python3
"""Local speech-to-text using sherpa-onnx (offline, no network, no API key).
Reads a WAV file and prints the transcript to stdout.

Uses the streaming zipformer English model (kroko). Model dir is resolved from
SVELKA_STT_MODEL_DIR, else the default under ~/.svelka/models.

Usage:
  python voice-stt.py <audio.wav>
Output: prints the transcript (or empty string if nothing recognized).
"""

import os
import sys
import wave

import numpy as np

DEFAULT_MODEL_DIR = os.path.expanduser(
    "~/.svelka/models/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06"
)


def resolve_model_dir() -> str:
    d = os.environ.get("SVELKA_STT_MODEL_DIR") or DEFAULT_MODEL_DIR
    if not os.path.isdir(d):
        raise FileNotFoundError(
            f"STT model dir not found: {d}. Set SVELKA_STT_MODEL_DIR."
        )
    return d


def transcribe_wav(path: str) -> str:
    try:
        import sherpa_onnx
    except ImportError:
        raise RuntimeError("sherpa-onnx not installed. Install: pip install sherpa-onnx")

    model_dir = resolve_model_dir()

    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        n = w.getnframes()
        raw = w.readframes(n)
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0

    recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=os.path.join(model_dir, "tokens.txt"),
        encoder=os.path.join(model_dir, "encoder.onnx"),
        decoder=os.path.join(model_dir, "decoder.onnx"),
        joiner=os.path.join(model_dir, "joiner.onnx"),
        num_threads=2,
        sample_rate=sr,
        feature_dim=80,
        enable_endpoint_detection=False,
        decoding_method="greedy_search",
        provider="cpu",
    )

    stream = recognizer.create_stream()
    stream.accept_waveform(sr, audio)
    # Tail padding so trailing words are flushed.
    tail = np.zeros(int(0.66 * sr), dtype=np.float32)
    stream.accept_waveform(sr, tail)
    stream.input_finished()

    while recognizer.is_ready(stream):
        recognizer.decode_stream(stream)

    return recognizer.get_result(stream).strip()


def main() -> None:
    if len(sys.argv) < 2:
        print("error: usage: voice-stt.py <audio.wav>", file=sys.stderr)
        sys.exit(1)
    path = sys.argv[1]
    try:
        print(transcribe_wav(path))
    except Exception as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
