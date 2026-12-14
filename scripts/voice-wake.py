#!/usr/bin/env python3
"""Wake word detector using sherpa-onnx (open-vocabulary, zero training).
Listens on the default mic for a configurable phrase. Prints "wake" to stdout
when detected, then exits.

Uses the streaming zipformer KWS model (gigaspeech, English). The model
directory is resolved from SVELKA_WAKE_MODEL_DIR, else the default under
~/.svelka/models. The wake phrase is tokenized at runtime with text2token and
written to a temp keywords file, so any phrase works without retraining.

Usage:
  python voice-wake.py --phrase "hey svelka" [--sensitivity 0.6] [--device null]
Output: prints "wake" on detection, "error: ..." on failure.
"""

import argparse
import os
import sys
import tempfile

try:
    import numpy as np
    import sounddevice as sd
except ImportError:
    sys.stderr.write(
        "voice-wake requires sounddevice and numpy. "
        "Install: pip install sounddevice numpy\n"
    )
    sys.exit(1)

SAMPLE_RATE = 16000
CHANNELS = 1
DTYPE = "float32"
BLOCK_MS = 80
BLOCK_SAMPLES = int(SAMPLE_RATE * BLOCK_MS / 1000)

DEFAULT_MODEL_DIR = os.path.expanduser(
    "~/.svelka/models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
)


def resolve_model_dir() -> str:
    d = os.environ.get("SVELKA_WAKE_MODEL_DIR") or DEFAULT_MODEL_DIR
    if not os.path.isdir(d):
        raise FileNotFoundError(
            f"KWS model dir not found: {d}. Set SVELKA_WAKE_MODEL_DIR."
        )
    return d


def tokenize_phrase(phrase: str, model_dir: str) -> str:
    """Tokenize a phrase into sherpa BPE tokens (e.g. '▁HE Y ▁S VE L K A')."""
    try:
        from sherpa_onnx.utils import text2token
    except ImportError:
        raise RuntimeError("sherpa-onnx not installed. Install: pip install sherpa-onnx")
    tokens = text2token(
        [phrase.upper()],
        tokens=os.path.join(model_dir, "tokens.txt"),
        tokens_type="bpe",
        bpe_model=os.path.join(model_dir, "bpe.model"),
    )
    if not tokens or not tokens[0]:
        raise RuntimeError(f"could not tokenize phrase: {phrase!r}")
    return " ".join(str(t) for t in tokens[0])


def listen_for_wake(
    phrase: str,
    sensitivity: float = 0.6,
    device: int | None = None,
) -> str:
    """Block until the wake phrase is heard. Returns "wake" or "error: ..."."""
    try:
        import sherpa_onnx
    except ImportError:
        return (
            "error: sherpa-onnx not installed. "
            "Install: pip install sherpa-onnx"
        )

    try:
        model_dir = resolve_model_dir()
    except FileNotFoundError as e:
        return f"error: {e}"

    # Tokenize the phrase and write a temp keywords file (one token line).
    try:
        token_line = tokenize_phrase(phrase, model_dir)
    except RuntimeError as e:
        return f"error: {e}"

    kw_fd, kw_path = tempfile.mkstemp(suffix=".txt", prefix="svelka-kw-")
    try:
        with os.fdopen(kw_fd, "w") as f:
            f.write(token_line + "\n")

        # keywords_threshold: sensitivity 0.0-1.0, higher = stricter.
        threshold = max(0.1, 1.0 - sensitivity)
        spotter = sherpa_onnx.KeywordSpotter(
            tokens=os.path.join(model_dir, "tokens.txt"),
            encoder=os.path.join(
                model_dir, "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
            ),
            decoder=os.path.join(
                model_dir, "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
            ),
            joiner=os.path.join(
                model_dir, "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
            ),
            keywords_file=kw_path,
            num_threads=2,
            sample_rate=SAMPLE_RATE,
            keywords_threshold=threshold,
            provider="cpu",
        )
    except Exception as e:
        return f"error: failed to create spotter: {e}"

    stream = spotter.create_stream()
    detected = False

    def callback(indata: np.ndarray, _frames: int, _time, _status) -> None:
        nonlocal detected
        samples = indata[:, 0] if indata.ndim > 1 else indata
        stream.accept_waveform(SAMPLE_RATE, samples.astype(np.float32))
        while spotter.is_ready(stream):
            spotter.decode_stream(stream)
            result = spotter.get_result(stream)
            if result:
                detected = True
                raise sd.CallbackStop()
        spotter.reset_stream(stream)

    try:
        with sd.InputStream(
            samplerate=SAMPLE_RATE,
            channels=CHANNELS,
            dtype=DTYPE,
            blocksize=BLOCK_SAMPLES,
            callback=callback,
            device=device,
        ):
            while not detected:
                sd.sleep(100)
    except sd.CallbackStop:
        pass
    finally:
        try:
            os.unlink(kw_path)
        except OSError:
            pass

    return "wake" if detected else "error: stream ended without detection"


def main() -> None:
    parser = argparse.ArgumentParser(description="Wake word detector (sherpa-onnx)")
    parser.add_argument("--phrase", default="hey svelka", help="Wake phrase")
    parser.add_argument("--sensitivity", type=float, default=0.6, help="0.0-1.0, higher = stricter")
    parser.add_argument("--device", type=str, default=None, help="PortAudio device index or name")
    args = parser.parse_args()

    device: int | None = None
    if args.device is not None and args.device != "null":
        try:
            device = int(args.device)
        except ValueError:
            # Try to find by name substring
            devices = sd.query_devices()
            for i, d in enumerate(devices):
                if args.device.lower() in d["name"].lower():
                    device = i
                    break
            if device is None:
                print(f"error: device '{args.device}' not found", file=sys.stderr)
                sys.exit(1)

    result = listen_for_wake(args.phrase, args.sensitivity, device)
    print(result)


if __name__ == "__main__":
    main()
