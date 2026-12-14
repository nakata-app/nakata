#!/usr/bin/env python3
"""Mock OpenAI-uyumlu streaming LLM sunucusu (bench icin).

Gercek API'ye gitmeden, TUI'yi token token besleyen uzun bir SSE stream doner.
Amac: streaming render yukunu (K-donma / freeze) gercek TUI'de tetiklemek.

Kullanim: BENCH_PORT=28947 python3 scripts/bench-mock-llm.py
Ortam:
  BENCH_TOKENS   toplam token sayisi (varsayilan 400)
  BENCH_DELAY_MS token arasi gecikme ms (varsayilan 8) - hizli akis freeze'i acar
"""
import json
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("BENCH_PORT", "28947"))
TOKENS = int(os.environ.get("BENCH_TOKENS", "400"))
DELAY_MS = int(os.environ.get("BENCH_DELAY_MS", "8"))
MARKED = os.environ.get("BENCH_MARKED_TOKENS") == "1"

# Gercekci bir cevap gibi coklu satir + kod blogu (render yukunu artirir).
WORDS = (
    "Streaming render altinda TUI davranisini olcuyoruz. Her token geldiginde "
    "transcript yeniden cizilmeli; React tam agaci reconcile ederse donma olur, "
    "Solid fine-grained sadece degisen satiri gunceller. Asagida uzun bir metin "
    "akiyor ki flush araligi (K-donma) gozlemlenebilsin.\n\n"
    "Kod blogu ornegi:\n```ts\nfunction render(state) {\n  return state.lines.map(draw);\n}\n```\n"
    "Devam eden paragraf: cadence 48ms ise akici, 1500ms ise ilk karakterden "
    "sonra uzun bir bosluk (freeze) gorunur. Benchmark bu boslugu byte-akis "
    "duraklamalari olarak yakalar.\n"
) * 40
CHUNKS = WORDS.split(" ")
STATS = {"requests": 0, "active": 0, "completed": 0, "tokens": 0}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        STATS["requests"] += 1
        STATS["active"] += 1
        length = int(self.headers.get("Content-Length", "0"))
        if length:
            self.rfile.read(length)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        delay = DELAY_MS / 1000.0
        sent = 0
        for i in range(TOKENS):
            token = (f"BENCHTOKEN{i:06d}Z " if MARKED
                     else CHUNKS[i % len(CHUNKS)] + " ")
            payload = {
                "id": "mock",
                "object": "chat.completion.chunk",
                "choices": [{"index": 0, "delta": {"content": token}, "finish_reason": None}],
            }
            try:
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                STATS["active"] -= 1
                return
            sent += 1
            STATS["tokens"] += 1
            time.sleep(delay)
        done = {"id": "mock", "object": "chat.completion.chunk",
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
        try:
            self.wfile.write(f"data: {json.dumps(done)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            STATS["active"] -= 1
            return
        STATS["active"] -= 1
        STATS["completed"] += 1

    def do_GET(self):
        if self.path == "/stats":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(STATS).encode())
            return
        # /v1/models gibi yoklamalar
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": [{"id": "mock-model"}]}).encode())


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[mock-llm] :{PORT} tokens={TOKENS} delay={DELAY_MS}ms", flush=True)
    srv.serve_forever()
