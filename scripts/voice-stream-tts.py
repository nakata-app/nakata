#!/usr/bin/env python3
"""Streaming text-to-speech using edge-tts (natural neural voices, free).
Synthesizes text and streams the audio chunks to stdout as they are produced,
so the caller can start playing the first chunk before synthesis finishes
(near-real-time playback).

This is the streaming counterpart of the TTS path in src/voice/tts.ts: instead
of writing a single file and waiting, it emits raw audio chunks (MP3) on stdout
so playback can begin immediately.

Protocol (stdout):
  Raw MP3 audio bytes, chunked. The caller reads until EOF.
  On error: "error: <msg>" on stderr, exit 1.

Usage:
  python voice-stream-tts.py --text "hello" [--voice tr-TR-EmelNeural] [--rate +0%]
"""

import argparse
import asyncio
import sys


async def stream_tts(text: str, voice: str, rate: str) -> None:
    try:
        import edge_tts
    except ImportError:
        sys.stderr.write(
            "voice-stream-tts requires edge-tts. Install: pip install edge-tts\n"
        )
        sys.exit(1)

    communicate = edge_tts.Communicate(text, voice=voice, rate=rate)
    # Stream chunks to stdout as they arrive. sys.stdout.buffer is unbuffered
    # enough for chunked audio; flush after each chunk so the consumer can
    # start playing immediately.
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            sys.stdout.buffer.write(chunk["data"])
            sys.stdout.buffer.flush()


def main() -> None:
    parser = argparse.ArgumentParser(description="Streaming TTS (edge-tts)")
    parser.add_argument("--text", required=True, help="Text to synthesize")
    parser.add_argument("--voice", default="tr-TR-EmelNeural", help="edge-tts voice")
    parser.add_argument("--rate", default="+0%", help="Speaking rate, e.g. +10%%")
    args = parser.parse_args()

    try:
        asyncio.run(stream_tts(args.text, args.voice, args.rate))
    except Exception as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
