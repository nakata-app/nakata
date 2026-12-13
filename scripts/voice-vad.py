#!/usr/bin/env python3
"""Voice Activity Detection recorder. Opens the mic, waits for speech above
an RMS threshold, records until silence, and writes a WAV file. Uses a
portable two-stage silence detection flow (speech confirmation → end detection).

Usage:
  python voice-vad.py --out /tmp/rec.wav [--threshold 200] [--silence 3.0] [--max 120]
Output: writes WAV to --out, prints "ok" on success, "silent" if no speech detected.
"""

import argparse
import signal
import struct
import sys
import threading
import wave
from pathlib import Path

try:
    import numpy as np
    import sounddevice as sd
except ImportError:
    sys.stderr.write(
        "voice-vad requires sounddevice and numpy. "
        "Install: pip install sounddevice numpy\n"
    )
    sys.exit(1)

SAMPLE_RATE = 16000
CHANNELS = 1
DTYPE = "int16"
BLOCK_MS = 80  # process audio in 80ms blocks (like openWakeWord)
BLOCK_SAMPLES = int(SAMPLE_RATE * BLOCK_MS / 1000)


def rms(block: np.ndarray) -> float:
    """Root mean square of an int16 audio block (0–32767 scale)."""
    if block.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(block.astype(np.float64) ** 2)))


def record_vad(
    out_path: str,
    threshold: float = 200.0,
    silence_duration: float = 3.0,
    speech_confirm: float = 0.3,
    max_duration: float = 120.0,
    device: str | int | None = None,
) -> str:
    """Record from mic with VAD. Returns "ok" or "silent"."""
    silence_blocks = int(silence_duration * 1000 / BLOCK_MS)
    confirm_blocks = int(speech_confirm * 1000 / BLOCK_MS)
    max_blocks = int(max_duration * 1000 / BLOCK_MS)

    frames: list[bytes] = []
    speech_confirmed = False
    speech_frames = 0
    silent_frames = 0
    total_blocks = 0
    finished = threading.Event()
    stop_requested = threading.Event()
    previous_stop_handler = None
    if (
        hasattr(signal, "SIGUSR1")
        and threading.current_thread() is threading.main_thread()
    ):
        previous_stop_handler = signal.getsignal(signal.SIGUSR1)
        signal.signal(signal.SIGUSR1, lambda _signum, _frame: stop_requested.set())

    def callback(indata: np.ndarray, _frames: int, _time, _status) -> None:
        nonlocal speech_confirmed, speech_frames, silent_frames, total_blocks
        block = indata[:, 0] if indata.ndim > 1 else indata
        level = rms(block)
        total_blocks += 1

        # Always collect audio while recording
        frames.append(block.tobytes())

        if level >= threshold:
            speech_frames += 1
            silent_frames = 0
            if not speech_confirmed and speech_frames >= confirm_blocks:
                speech_confirmed = True
        else:
            speech_frames = 0
            if speech_confirmed:
                silent_frames += 1

        # Stop conditions
        if speech_confirmed and silent_frames >= silence_blocks:
            finished.set()
            raise sd.CallbackStop()
        if total_blocks >= max_blocks:
            finished.set()
            raise sd.CallbackStop()
        # No speech at all for 15s → give up
        if not speech_confirmed and total_blocks >= int(15 * 1000 / BLOCK_MS):
            finished.set()
            raise sd.CallbackStop()

    try:
        with sd.InputStream(
            samplerate=SAMPLE_RATE,
            channels=CHANNELS,
            dtype=DTYPE,
            blocksize=BLOCK_SAMPLES,
            callback=callback,
            device=device,
        ):
            # CallbackStop ends the stream on PortAudio's callback thread; the
            # event also releases this main loop. SIGUSR1 provides a graceful
            # manual stop so the collected WAV can still be transcribed.
            while not finished.is_set() and not stop_requested.is_set():
                sd.sleep(100)
    except sd.CallbackStop:
        pass
    finally:
        if previous_stop_handler is not None:
            signal.signal(signal.SIGUSR1, previous_stop_handler)

    if not speech_confirmed or len(frames) == 0:
        return "silent"

    # Write WAV
    data = b"".join(frames)
    with wave.open(out_path, "wb") as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(2)  # int16
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(data)

    return "ok"


def main() -> None:
    parser = argparse.ArgumentParser(description="VAD voice recorder")
    parser.add_argument("--out", required=True, help="Output WAV path")
    parser.add_argument("--threshold", type=float, default=200.0, help="RMS threshold (0-32767)")
    parser.add_argument("--silence", type=float, default=3.0, help="Silence seconds before auto-stop")
    parser.add_argument("--max", type=float, default=120.0, help="Max recording seconds")
    parser.add_argument("--device", default="", help="sounddevice input name or index")
    args = parser.parse_args()

    result = record_vad(
        out_path=args.out,
        threshold=args.threshold,
        silence_duration=args.silence,
        max_duration=getattr(args, "max"),
        device=int(args.device) if args.device.isdigit() else (args.device or None),
    )
    print(result)


if __name__ == "__main__":
    main()
