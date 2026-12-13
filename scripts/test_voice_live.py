"""GPT Live contract checks using a localhost WebSocket and fake audio capture."""
import asyncio
import base64
import importlib.util
import json
import os
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, patch

import websockets

spec = importlib.util.spec_from_file_location("voice_live", Path(__file__).with_name("voice-live.py"))
live = importlib.util.module_from_spec(spec)
spec.loader.exec_module(live)


class KeySelection(unittest.TestCase):
    def test_explicit_key_wins_without_reading_dotenv(self):
        with patch.dict(os.environ, {"SVELKA_LIVE_KEY": "explicit", "OPENAI_API_KEY": "ambient"}, clear=True), patch("dotenv.dotenv_values") as dotenv:
            self.assertEqual(live.load_key(), "explicit")
            dotenv.assert_not_called()

    def test_existing_voice_commander_key_precedes_ambient(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "ambient"}, clear=True), patch("dotenv.dotenv_values", return_value={"OPENAI_API_KEY": "existing"}):
            self.assertEqual(live.load_key(), "existing")

    def test_ambient_fallback_and_missing_key(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": "ambient"}, clear=True), patch("dotenv.dotenv_values", return_value={}):
            self.assertEqual(live.load_key(), "ambient")
        with patch.dict(os.environ, {}, clear=True), patch("dotenv.dotenv_values", return_value={}):
            with self.assertRaisesRegex(RuntimeError, "anahtarı yok"):
                live.load_key()


class LiveWebSocket(unittest.IsolatedAsyncioTestCase):
    async def run_session(self, handler, capture=None):
        async with websockets.serve(handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            with patch.object(live, "LIVE_URL", f"ws://127.0.0.1:{port}"), patch.object(live, "TAIL_BLOCKS", 0), patch.object(live, "TIMEOUT", 1), patch.object(live, "capture_audio", capture or AsyncMock()), patch.dict(os.environ, {"SVELKA_LIVE_KEY": "local-test-key"}, clear=True):
                return await live.dictate("fake-device")

    async def test_exact_input_only_concat_and_wire_contract(self):
        sent = []

        async def handler(ws):
            self.assertEqual(ws.request.headers["Authorization"], "Bearer local-test-key")
            start = json.loads(await ws.recv())
            sent.append(start)
            await ws.send(json.dumps({"type": "session.started"}))
            audio = json.loads(await ws.recv())
            sent.append(audio)
            for kind, delta in [("session.input_transcript.delta", "Türk"), ("session.output_transcript.delta", "IGNORE THIS"), ("session.input_transcript.delta", "çe "), ("session.input_transcript.delta", "deneme")]:
                await ws.send(json.dumps({"type": kind, "delta": delta}))
            sent.append(json.loads(await ws.recv()))
            await ws.send(json.dumps({"type": "session.closed"}))

        async def capture(queue, stop, device, audio_file):
            self.assertEqual(device, "fake-device")
            self.assertFalse(stop.is_set())
            await queue.put(b"\x00\x01")

        result = await self.run_session(handler, capture)
        self.assertEqual(result, "Türkçe deneme")
        self.assertEqual([event["type"] for event in sent], ["session.start", "session.input_audio.append", "session.close"])
        session = sent[0]["session"]
        self.assertEqual(session["model"], "gpt-live-1")
        self.assertEqual(session["audio"]["format"], {"type": "audio/pcm", "rate": 16000})
        self.assertEqual(session["delegation"], {"type": "client"})
        self.assertIn("Türkçe", session["instructions"])
        self.assertEqual(sent[1]["audio"], "AAE=")

    async def test_start_error_closes_microphone_and_hides_payload(self):
        opened = asyncio.Event()
        closed = asyncio.Event()

        async def capture(queue, stop, device, audio_file):
            opened.set()
            try:
                await stop.wait()
            finally:
                closed.set()

        async def handler(ws):
            self.assertTrue(opened.is_set())
            await ws.recv()
            await ws.send(json.dumps({"type": "error", "message": "do not echo secret payload"}))

        with self.assertRaisesRegex(RuntimeError, "başlatılamadı"):
            await self.run_session(handler, capture)
        self.assertTrue(closed.is_set())

    async def test_delayed_handshake_preserves_buffer_after_microphone_stops(self):
        closed = asyncio.Event()
        first = b"\x01\x02" * 20
        second = b"\x03\x04" * 20
        audio = []

        async def capture(queue, stop, device, audio_file):
            await queue.put(first)
            await queue.put(second)
            stop.set()
            closed.set()

        async def handler(ws):
            await ws.recv()
            await asyncio.sleep(.05)
            self.assertTrue(closed.is_set(), "microphone closes before delayed handshake")
            await ws.send(json.dumps({"type": "session.started"}))
            while True:
                event = json.loads(await ws.recv())
                if event["type"] == "session.close":
                    break
                audio.append(base64.b64decode(event["audio"]))
            await ws.send(json.dumps({"type": "session.closed"}))

        self.assertEqual(await self.run_session(handler, capture), "")
        self.assertEqual(audio, [first, second])

    async def test_closed_without_session_closed_rejects_partial_text(self):
        async def handler(ws):
            await ws.recv()
            await ws.send(json.dumps({"type": "session.started"}))
            await ws.send(json.dumps({"type": "session.input_transcript.delta", "delta": "partial"}))
            await ws.recv()
            await ws.close()

        with self.assertRaisesRegex(RuntimeError, "session.closed"):
            await self.run_session(handler)


if __name__ == "__main__":
    unittest.main()
