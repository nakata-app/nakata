#!/usr/bin/env python3
"""Streaming speech-to-text using sherpa-onnx (offline, no network, no API key).
Opens the mic and feeds the OnlineRecognizer live, printing partial transcripts
to stdout as they are recognized, then the final transcript when the utterance
ends (VAD: speech confirmation then silence).

This is the streaming counterpart of voice-stt.py: instead of reading a WAV
file, it consumes mic audio block-by-block so the caller can act on partial
text before the user finishes speaking (near-real-time).

Protocol (one line per event, stdout):
  PARTIAL\t<text>   — a partial transcript (may change as more audio arrives)
  FINAL\t<text>     — the final transcript for the utterance
  SILENT            — no speech detected before the timeout
  error: <msg>      — fatal error (stderr)

Usage:
  python voice-stream-stt.py [--threshold 200] [--silence 3.0] [--max 120] [--device null]
"""

import argparse
import os
import sys
import threading

import numpy as np

try:
    import sounddevice as sd
except ImportError:
    sys.stderr.write(
        "voice-stream-stt requires sounddevice and numpy. "
        "Install: pip install sounddevice numpy\n"
    )
    sys.exit(1)

SAMPLE_RATE = 16000
CHANNELS = 1
DTYPE = "float32"
BLOCK_MS = 80
BLOCK_SAMPLES = int(SAMPLE_RATE * BLOCK_MS / 1000)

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


def rms(block: np.ndarray) -> float:
    """Root mean square of a float32 audio block (0.0-1.0 scale)."""
    if block.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(block.astype(np.float64) ** 2)))


def stream_stt(
    threshold: float = 0.02,
    silence_duration: float = 3.0,
    speech_confirm: float = 0.3,
    max_duration: float = 120.0,
    device: str | int | None = None,
) -> None:
    try:
        import sherpa_onnx
    except ImportError:
        raise RuntimeError("sherpa-onnx not installed. Install: pip install sherpa-onnx")

    model_dir = resolve_model_dir()
    recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=os.path.join(model_dir, "tokens.txt"),
        encoder=os.path.join(model_dir, "encoder.onnx"),
        decoder=os.path.join(model_dir, "decoder.onnx"),
        joiner=os.path.join(model_dir, "joiner.onnx"),
        num_threads=2,
        sample_rate=SAMPLE_RATE,
        feature_dim=80,
        enable_endpoint_detection=False,
        decoding_method="greedy_search",
        provider="cpu",
    )
    stream = recognizer.create_stream()

    silence_blocks = int(silence_duration * 1000 / BLOCK_MS)
    confirm_blocks = int(speech_confirm * 1000 / BLOCK_MS)
    max_blocks = int(max_duration * 1000 / BLOCK_MS)

    speech_confirmed = False
    silent_blocks = 0
    total_blocks = 0
    last_partial = ""
    finished = threading.Event()

    def callback(indata, frames, time_info, status):
        nonlocal speech_confirmed, silent_blocks, total_blocks, last_partial
        block = indata[:, 0]
        stream.accept_waveform(SAMPLE_RATE, block)
        while recognizer.is_ready(stream):
            recognizer.decode_stream(stream)

        level = rms(block)
        if not speech_confirmed:
            if level > threshold:
                speech_confirmed = True
                silent_blocks = 0
        else:
            if level > threshold:
                silent_blocks = 0
            else:
                silent_blocks += 1

        partial = recognizer.get_result(stream).strip()
        if partial != last_partial:
            last_partial = partial
            if partial:
                print(f"PARTIAL\t{partial}", flush=True)

        total_blocks += 1
        if speech_confirmed and silent_blocks >= silence_blocks:
            finished.set()
            raise sd.CallbackStop
        if total_blocks >= max_blocks:
            finished.set()
            raise sd.CallbackStop

    try:
        with sd.InputStream(
            samplerate=SAMPLE_RATE,
            channels=CHANNELS,
            dtype=DTYPE,
            blocksize=BLOCK_SAMPLES,
            device=device,
            callback=callback,
        ):
            # CallbackStop ends the stream on PortAudio's callback thread; the
            # event also releases this main loop.
            while not finished.is_set():
                sd.sleep(100)
    except sd.CallbackStop:
        pass

    if not speech_confirmed:
        print("SILENT", flush=True)
        return

    # Flush trailing audio so the final words are recognized.
    tail = np.zeros(int(0.66 * SAMPLE_RATE), dtype=np.float32)
    stream.accept_waveform(SAMPLE_RATE, tail)
    stream.input_finished()
    while recognizer.is_ready(stream):
        recognizer.decode_stream(stream)

    final = recognizer.get_result(stream).strip()
    print(f"FINAL\t{final}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Streaming STT (sherpa-onnx)")
    parser.add_argument("--threshold", type=float, default=0.02, help="RMS threshold (0.0-1.0)")
    parser.add_argument("--silence", type=float, default=3.0, help="Silence seconds before end")
    parser.add_argument("--max", type=float, default=120.0, help="Max listening seconds")
    parser.add_argument("--device", type=str, default=None, help="PortAudio device index or name")
    args = parser.parse_args()

    device: int | None = None
    if args.device is not None and args.device != "null":
        try:
            device = int(args.device)
        except ValueError:
            devices = sd.query_devices()
            for i, d in enumerate(devices):
                if args.device.lower() in d["name"].lower():
                    device = i
                    break
            if device is None:
                print(f"error: device '{args.device}' not found", file=sys.stderr)
                sys.exit(1)

    try:
        stream_stt(
            threshold=args.threshold,
            silence_duration=args.silence,
            max_duration=args.max,
            device=device,
        )
    except Exception as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
