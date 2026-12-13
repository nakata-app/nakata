#!/usr/bin/env python3
"""PTY uçtan uca testi: /terminal ve !bang TTY devri (interactive shell behavior).

TUI'yi PTY altinda boot eder, "!echo SHELL_DELEGATED_OK" gonderir ve:
  1) alt-screen cikisinin oldugunu (raw mode + alt-screen seq),
  2) shell komutunun calistigini (echo ciktisi gorunur),
  3) TUI'ye geri donusun oldugunu (alt-screen girisi yeniden) dogrular.

Kullanim:
  SVELKA_BIN=/tmp/.svelka-terminal-test python3 scripts/verify-terminal-delegation.py
"""
import os, pty, re, select, signal, subprocess, time, sys

PROJECT = "/Users/macmini/Projects/svelka-work"
BIN = os.environ.get("SVELKA_BIN", "/tmp/.svelka-terminal-test")
PORT = 28949

# --- mock LLM (SSE stream) ---
MOCK = subprocess.Popen(
    [sys.executable, os.path.join(PROJECT, "scripts", "bench-mock-llm.py")],
    env={**os.environ, "BENCH_PORT": str(PORT), "BENCH_TOKENS": "40", "BENCH_DELAY_MS": "2"},
)
time.sleep(1.0)

env = {
    **os.environ,
    "SVELKA_PROVIDER": "custom",
    "CUSTOM_LLM_BASE_URL": f"http://127.0.0.1:{PORT}/v1",
    "OPENAI_API_KEY": "sk-local-terminal",
    "SVELKA_MODEL": "mock-model",
    "SVELKA_PERMISSION_MODE": "bypassPermissions",
    "SVELKA_MOUSE_TRACKING": "off",
    "SVELKA_MEMORY_PER_TURN": "0",
    "SVELKA_MEMORY_WRITEBACK": "0",
    "SVELKA_MEMORY_FEEDBACK": "0",
    "SVELKA_HOME": "/tmp/.svelka-terminal-home",
    "TERM": "xterm-256color",
}

master, slave = pty.openpty()
proc = subprocess.Popen([BIN], cwd=PROJECT, env=env,
                        stdin=slave, stdout=slave, stderr=slave,
                        start_new_session=True)
os.close(slave)

ANSI = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\]|[\x00-\x08\x0b\x0c\x0e-\x1f]")
ALT_ENTER = "\x1b[?1049h"
ALT_EXIT = "\x1b[?1049l"

buf = ""
delegated = False
returned = False
marker = "SHELL_DELEGATED_OK"
started = time.monotonic()
deadline = started + 25
typed = False

try:
    while proc.poll() is None and time.monotonic() < deadline:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if data:
                buf = (buf + data.decode("utf8", "ignore"))[-400000:]
                clean = ANSI.sub("", buf)
                if marker in clean:
                    delegated = True
                # Geri donus: alt-screen yeniden aktif + TUI prompt alani
                if ALT_ENTER in buf and marker in clean:
                    # shell bittikten SONRA alt-screen yeniden girdiyse donus OK
                    exit_idx = buf.rfind(ALT_EXIT)
                    enter_idx = buf.rfind(ALT_ENTER)
                    if exit_idx != -1 and enter_idx > exit_idx:
                        returned = True
        if not typed and time.monotonic() - started >= 4:
            os.write(master, b"!echo SHELL_DELEGATED_OK")
            time.sleep(0.15)
            os.write(master, b"\r")
            typed = True
        # 12s sonra shell cikmak icin exit yaz (interaktif zsh)
        if typed and delegated and not returned and time.monotonic() - started >= 11:
            os.write(master, b"exit\r")
            time.sleep(0.1)
finally:
    os.killpg(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=2)
    os.close(master)
    MOCK.terminate()
    try:
        MOCK.wait(timeout=2)
    except subprocess.TimeoutExpired:
        MOCK.kill()

print("=== terminal delegation PTY test ===")
print(f"  shell komutu calisti (marker gorundu): {delegated}")
print(f"  alt-screen geri donus saglandi:       {returned}")
if delegated and returned:
    print("RESULT: PASS")
    sys.exit(0)
else:
    # hata ayiklama: son 2000 temiz karakter
    print("--- son cikti (temizlenmis) ---")
    print(ANSI.sub("", buf)[-2000:])
    print("RESULT: FAIL")
    sys.exit(1)
