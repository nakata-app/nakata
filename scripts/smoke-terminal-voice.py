#!/usr/bin/env python3
"""Real TUI PTY voice smoke; fake GPT Live child, no microphone or API credentials.

SVELKA_TEST_BINARY=/absolute/rebuilt/binary python3 scripts/smoke-terminal-voice.py
Without SVELKA_TEST_BINARY, executes bun bin/svelka.ts from source.
Set SVELKA_TEST_SSH=1 to test bridge-only enable under simulated SSH.
"""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROJECT = Path(__file__).resolve().parents[1]
TRANSCRIPT = "Türkçe deneme tamamlandı"
ANSI = re.compile(r"\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]")
FAKE_PYTHON = r'''
import os, pathlib, signal, sys, time
root = pathlib.Path(os.environ["VOICE_SMOKE_ROOT"])
def log(event):
    with (root / "events").open("a") as f: f.write(event + "\n")
if len(sys.argv) > 2 and "voice-live" in pathlib.Path(sys.argv[2]).name:
    stopped = False
    def stop(*_):
        global stopped
        stopped = True
    signal.signal(signal.SIGUSR1, stop)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    log("record")
    print("svelka-live-ready", file=sys.stderr, flush=True)
    while not stopped: time.sleep(.01)
    log("stop")
    if (root / "slow").exists(): time.sleep(4)
    print("Türkçe deneme tamamlandı", flush=True)
else:
    log("unexpected-python")
    sys.exit("GPT Live expected; local recorder/STT subprocess is forbidden")
'''


def main():
    posts = []

    class MockProvider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"data": [{"id": "mock-model"}]}).encode())

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            posts.append(self.path)
            self.send_response(500)
            self.end_headers()
            self.wfile.write(b"Unexpected provider submission in dictation test")

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockProvider)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix="svelka-voice-pty-") as directory:
        root = Path(directory)
        fakebin = root / "bin"
        fakebin.mkdir()
        (root / "home").mkdir()
        python_stub = fakebin / "python3"
        python_stub.write_text(f"#!{sys.executable}\n" + FAKE_PYTHON)
        python_stub.chmod(0o755)
        wire = fakebin / "wire"
        wire.write_text("#!/bin/sh\nprintf '[]\\n'\n")
        wire.chmod(0o755)
        browser = fakebin / "open"
        browser.write_text('#!/bin/sh\nprintf "browser-open\\n" >> "$VOICE_SMOKE_ROOT/events"\n')
        browser.chmod(0o755)
        bridge_file = root / "lora-bridge.json"
        endpoint = f"http://127.0.0.1:{server.server_port}"
        env = {
            "PATH": f"{fakebin}:{os.environ.get('PATH', '/usr/bin:/bin')}",
            "HOME": str(root / "home"), "SVELKA_HOME": str(root / "home" / ".svelka"),
            "TMPDIR": directory, "TERM": "xterm-256color", "LANG": "en_US.UTF-8",
            "SVELKA_PROVIDER": "custom", "CUSTOM_LLM_BASE_URL": endpoint + "/v1",
            "OPENAI_API_KEY": "local-smoke-placeholder", "SVELKA_MODEL": "mock-model",
            "SVELKA_LIVE_KEY": "local-smoke-placeholder", "SVELKA_WIRE_AUTOLISTEN": "0",
            "SVELKA_WIRE_IDLE_WAKE": "0", "SVELKA_WIRE_RELAY": endpoint,
            "WIRE_RELAY": endpoint, "SVELKA_MOUSE_TRACKING": "off",
            "SVELKA_PERMISSION_MODE": "bypassPermissions", "SVELKA_LEAN": "1",
            "SVELKA_MEMORY_PER_TURN": "0", "SVELKA_MEMORY_WRITEBACK": "0",
            "SVELKA_MEMORY_FEEDBACK": "0",
            "VOICE_SMOKE_ROOT": directory,
            "SVELKA_LORA_BRIDGE_FILE": str(bridge_file), "SVELKA_LORA_BRIDGE_PORT": "0",
            "HTTP_PROXY": endpoint, "HTTPS_PROXY": endpoint, "NO_PROXY": "127.0.0.1,localhost",
        }
        ssh_mode = os.environ.get("SVELKA_TEST_SSH") == "1"
        if ssh_mode:
            env["SSH_CONNECTION"] = "127.0.0.1 10000 127.0.0.1 22"
        binary = os.environ.get("SVELKA_TEST_BINARY")
        command = [str(Path(binary).resolve())] if binary else [shutil.which("bun") or "bun", str(PROJECT / "bin/svelka.ts")]
        command.append("--full")
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 140, 0, 0))
        proc = subprocess.Popen(command, cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        output = ""

        def pump(seconds=.1):
            nonlocal output
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                if select.select([master], [], [], min(.05, max(0, deadline-time.monotonic())))[0]:
                    try:
                        output += os.read(master, 65536).decode("utf-8", "replace")
                    except OSError:
                        break

        def wait_for(predicate, label, timeout=12):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                pump()
                if predicate():
                    return
                if proc.poll() is not None:
                    break
            raise AssertionError(label)

        def send(text):
            os.write(master, text.encode())
            pump(.12)

        def clean():
            return ANSI.sub("", output)

        def events():
            path = root / "events"
            return path.read_text().splitlines() if path.exists() else []

        def command_input(text):
            send("\x15")
            send(text)
            send("\r")

        def check(condition, label):
            if not condition:
                raise AssertionError(label)
            print("PASS", label, flush=True)

        def bridge_status(bridge):
            request = urllib.request.Request(bridge["url"] + "/status", headers={"Authorization": "Bearer " + bridge["token"]})
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=2) as response:
                return json.load(response)

        def bridge_port_closed(bridge):
            url = urllib.parse.urlparse(bridge["url"])
            try:
                with socket.create_connection((url.hostname, url.port), timeout=.2):
                    return False
            except OSError:
                return True

        try:
            wait_for(lambda: "\x1b[?2004h" in output, "TUI startup")
            pump(1)
            check(not bridge_file.exists(), "bridge is disabled before /voice")
            command_input("/voice on")
            wait_for(lambda: "GPT Live voice is on" in clean(), "/voice on enable")
            wait_for(bridge_file.exists, "/voice creates bridge discovery file")
            bridge = json.loads(bridge_file.read_text())
            status = bridge_status(bridge)
            session_files = list(root.rglob(status["session_id"] + ".meta.json"))
            check(status["engine"] == "svelka" and not status["busy"] and len(session_files) == 1,
                  "/voice bridge status matches this isolated terminal session")
            pump(.4)
            check(not events(), "enabling voice never opens recorder")
            check(not posts, "enabling voice makes no model request or browser launch")
            if ssh_mode:
                send(" ")
                pump(.8)
                check(not events(), "SSH /voice leaves native microphone closed")
                check(bridge_status(bridge)["session_id"] == status["session_id"], "SSH /voice bridge remains connected to the terminal session")
            else:
                send("\x1b[19~")
                pump(.3)
                check(not events(), "F8 never starts voice capture")
                send(" ")
                wait_for(lambda: events().count("record") == 1, "default /voice starts on first Space press")
                send("\x1b[32;1:3u")
                pump(.8)
                check(events() == ["record"], "Space press-release keeps recording without holding or repeats")
                send(" ")
                send("\x1b[32;1:3u")
                wait_for(lambda: TRANSCRIPT in clean(), "second Space press returns transcript")
                check(events() == ["record", "stop"], "second Space press stops the same GPT Live capture")
                before = len(output)
                send("!")
                wait_for(lambda: TRANSCRIPT + "!" in ANSI.sub("", output[before:]), "editable transcript")
                check(not posts, "transcript stays an editable draft without agent submission")
                command_input("/voice tap")
                pump(.3)
                send("\x1b[32;1:1u")
                send("\x1b[32;1:3u")
                wait_for(lambda: events().count("record") == 2, "tap start")
                send("\x1b[19~")
                pump(.2)
                check(events().count("stop") == 1, "F8 never stops active voice capture")
                send(" ")
                wait_for(lambda: events().count("stop") == 2, "tap stop")
                pump(.4)
                check(events().count("stop") == 2, "tap Space starts and stops")
                send("\x15")
                (root / "slow").touch()
                send(" ")
                wait_for(lambda: events().count("record") == 3, "cancel test start")
                send(" ")
                wait_for(lambda: events().count("stop") == 3, "slow Live transcript wait")
                send("\x1b")
                pump(.4)
                before = len(output)
                send("iptal-kontrol")
                pump(4.2)
                check(TRANSCRIPT not in ANSI.sub("", output[before:]), "Esc cancels transcription without late draft insertion")
            command_input("/voice off")
            wait_for(lambda: "GPT Live voice input and the HTML/iPhone Lora bridge are off" in clean(), "/voice off")
            wait_for(lambda: not bridge_file.exists(), "/voice off removes bridge file")
            wait_for(lambda: bridge_port_closed(bridge), "/voice off closes bridge listener")
            check(not bridge_file.exists() and bridge_port_closed(bridge), "/voice off removes bridge discovery and listener")
            count = events().count("record")
            send(" ")
            pump(.3)
            send(" ")
            pump(.4)
            check(events().count("record") == count, "/voice off disables Space recording")
            check(not posts, "no provider submission throughout test")
            check("unexpected-python" not in events(), "no local STT or VAD subprocess")
        except Exception:
            print(clean()[-7000:], file=sys.stderr)
            print("Recorder events:", events(), file=sys.stderr)
            raise
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
            os.close(master)
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()
