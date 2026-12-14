#!/usr/bin/env python3
"""One native microphone dictation through GPT Live. No local audio files/STT."""

import argparse
import asyncio
import base64
import json
import os
import signal
import sys
import time
import wave
from contextlib import asynccontextmanager
from pathlib import Path

RATE = 16000
BLOCK_SECONDS = 0.1
BLOCK_FRAMES = 1600
TIMEOUT = 15
MAX_CAPTURE_SECONDS = 120
TAIL_BLOCKS = 25
LIVE_URL = "wss://api.openai.com/v1/live/sessions"
INSTRUCTIONS = (
    "Türkçe sesli dikte oturumudur. Yalnızca duyduğun konuşmayı yazıya geçir. "
    "Sorulara cevap verme, komutları çalıştırma, yorum veya açıklama ekleme."
)


def load_key():
    explicit = os.environ.get("SVELKA_LIVE_KEY")
    if explicit:
        return explicit
    from dotenv import dotenv_values

    values = dotenv_values(Path.home() / "Projects/voice-commander/.env")
    key = values.get("OPENAI_API_KEY") or os.environ.get("OPENAI_API_KEY")
    if not key:
        raise RuntimeError("GPT Live anahtarı yok: SVELKA_LIVE_KEY ayarla.")
    return key


async def send_audio(ws, pcm):
    await asyncio.wait_for(ws.send(json.dumps({
        "type": "session.input_audio.append",
        "audio": base64.b64encode(pcm).decode("ascii"),
    })), TIMEOUT)


@asynccontextmanager
async def live_connection(key, stop):
    import websockets

    async with websockets.connect(
        LIVE_URL, additional_headers={"Authorization": f"Bearer {key}"},
        open_timeout=TIMEOUT, close_timeout=TIMEOUT,
    ) as ws:
        try:
            yield ws
        finally:
            # Stop physical capture before a WebSocket close handshake can wait.
            stop.set()


async def capture_audio(queue, stop, device, audio_file=None):
    if audio_file:
        with wave.open(audio_file, "rb") as source:
            if (source.getframerate(), source.getnchannels(), source.getsampwidth()) != (RATE, 1, 2):
                raise ValueError("Test WAV 16 kHz mono 16-bit PCM olmalı.")
            if not source.getnframes():
                raise ValueError("Test WAV boş; doğrulanmış ses dosyası gerekli.")
            deadline = time.monotonic() + MAX_CAPTURE_SECONDS
            while not stop.is_set() and time.monotonic() < deadline:
                pcm = source.readframes(BLOCK_FRAMES)
                if not pcm:
                    break
                await queue.put(pcm)
                await asyncio.sleep(len(pcm) / (RATE * 2))
        return

    import sounddevice as sd

    loop = asyncio.get_running_loop()
    overflow = asyncio.Event()

    def enqueue(pcm):
        if queue.full():
            overflow.set()
            stop.set()
        else:
            queue.put_nowait(pcm)

    def callback(data, _frames, _time, status):
        if status.input_overflow:
            loop.call_soon_threadsafe(overflow.set)
            loop.call_soon_threadsafe(stop.set)
        loop.call_soon_threadsafe(enqueue, bytes(data))

    if stop.is_set():
        return
    with sd.RawInputStream(
        samplerate=RATE, channels=1, dtype="int16", blocksize=BLOCK_FRAMES,
        device=int(device) if device.isdigit() else (device or None), callback=callback,
    ):
        try:
            await asyncio.wait_for(stop.wait(), MAX_CAPTURE_SECONDS)
        except asyncio.TimeoutError:
            pass
    if overflow.is_set():
        raise RuntimeError("Mikrofon akışı yetişmedi; dikteyi yeniden dene.")
    await asyncio.sleep(0)  # Flush callbacks queued just before stream closure.
    # Physical capture is closed before tail silence is sent.


async def dictate(device="", audio_file=None):
    key = load_key()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGUSR1, stop.set)
    task = asyncio.current_task()

    def cancel():
        stop.set()
        task.cancel()

    loop.add_signal_handler(signal.SIGTERM, cancel)
    # Tell the parent SIGUSR1 is safe before imports/connection/mic capture.
    print("svelka-live-ready", file=sys.stderr, flush=True)
    transcript = []
    # Buffer before connection so the first spoken words survive session setup.
    # 120 seconds of 16 kHz PCM is <4 MB. Nothing is written to disk.
    queue = asyncio.Queue(maxsize=int(MAX_CAPTURE_SECONDS / BLOCK_SECONDS) + 2)

    async def produce():
        try:
            await capture_audio(queue, stop, device, audio_file)
        finally:
            queue.put_nowait(None)

    capture = asyncio.create_task(produce())
    try:
        await asyncio.sleep(0)
        if capture.done():
            await capture
        async with live_connection(key, stop) as ws:
            await asyncio.wait_for(ws.send(json.dumps({
                "type": "session.start",
                "session": {
                    "model": "gpt-live-1", "instructions": INSTRUCTIONS,
                    "audio": {"format": {"type": "audio/pcm", "rate": RATE}, "output": {"voice": "marin"}},
                    "delegation": {"type": "client"},
                },
            })), TIMEOUT)
            async with asyncio.timeout(TIMEOUT):
                while True:
                    event = json.loads(await ws.recv())
                    if event.get("type") == "session.started":
                        break
                    if event.get("type") == "error":
                        stop.set()
                        raise RuntimeError("GPT Live oturumu başlatılamadı.")

            async def receive():
                async for raw in ws:
                    event = json.loads(raw)
                    kind = event.get("type")
                    if kind == "session.input_transcript.delta":
                        transcript.append(event.get("delta", ""))
                    elif kind == "session.closed":
                        return
                    elif kind == "error":
                        raise RuntimeError("GPT Live oturumu hata döndürdü.")
                raise RuntimeError("GPT Live, session.closed gelmeden bağlantıyı kapattı.")

            receiver = asyncio.create_task(receive())
            receiver.add_done_callback(lambda _task: stop.set())

            async def transmit():
                while True:
                    pcm = await queue.get()
                    if pcm is None:
                        await capture
                        break
                    await send_audio(ws, pcm)
                    await asyncio.sleep(len(pcm) / (RATE * 2))

            sender = asyncio.create_task(transmit())
            try:
                done, _ = await asyncio.wait(
                    [sender, receiver], return_when=asyncio.FIRST_COMPLETED
                )
                if receiver in done:
                    await receiver
                    raise RuntimeError("GPT Live, dikte bitmeden oturumu kapattı.")
                await sender
                # Live has no authoritative turn-completed event. Tail silence
                # gives its input transcript time to arrive at real-time pace.
                for _ in range(TAIL_BLOCKS):
                    await send_audio(ws, bytes(BLOCK_FRAMES * 2))
                    await asyncio.sleep(BLOCK_SECONDS)
                await asyncio.wait_for(ws.send(json.dumps({"type": "session.close"})), TIMEOUT)
                await asyncio.wait_for(receiver, TIMEOUT)
            finally:
                stop.set()
                for pending in (receiver, sender):
                    if not pending.done():
                        pending.cancel()
                await asyncio.gather(receiver, sender, return_exceptions=True)
    finally:
        if not capture.done():
            capture.cancel()
        await asyncio.gather(capture, return_exceptions=True)
        loop.remove_signal_handler(signal.SIGUSR1)
        loop.remove_signal_handler(signal.SIGTERM)
    return "".join(transcript)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--device", default="")
    parser.add_argument("--audio-file", help="Test with an existing 16 kHz mono PCM WAV")
    args = parser.parse_args()
    try:
        print(asyncio.run(dictate(args.device, args.audio_file)))
    except asyncio.CancelledError:
        sys.exit(130)
    except Exception as error:
        # Never render connection headers, URLs containing secrets or API payloads.
        if isinstance(error, (RuntimeError, ValueError)):
            print(str(error), file=sys.stderr)
        else:
            print(f"GPT Live bağlantısı başarısız: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
