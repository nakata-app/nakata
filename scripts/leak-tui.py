#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# TUI leak harness: runs the REAL svelka TUI inside a pty and drives it with
# SGR mouse-motion floods + wheel floods + a streaming mock response, while
# sampling the child's RSS every 200ms. Reproduces the reported "freeze after
# ~5 min" conditions (continuous render pressure + input flood) and measures
# whether RSS grows unboundedly.
#
# Env:
#   LEAK_SECONDS   total wall cap (default 60)
#   LEAK_PHASES    comma list: idle,motion,wheel,stream,mix  (default all)
#   MOCK_TOKENS    mock stream size (default 20000)
#   MOCK_PORT      mock server port (default 8947)
#   HOME           if unset, a temp HOME is created
# Output: /tmp/svelka-tui-leak.log (t=ms rss=MB cpu=% lines)

import os, pty, subprocess, time, select, signal, socket, sys, tempfile, shutil

PROJECT = "/Users/macmini/Projects/svelka-work"
PORT = int(os.environ.get("MOCK_PORT", "8947"))
TOKENS = int(os.environ.get("MOCK_TOKENS", "20000"))
SECONDS = int(os.environ.get("LEAK_SECONDS", "60"))
PHASES = [p.strip() for p in os.environ.get("LEAK_PHASES", "idle,motion,wheel,stream,mix").split(",")]
OUT_LOG = "/tmp/svelka-tui-leak.log"

home = os.environ.get("LEAK_HOME")
cleanup_home = False
if not home:
    home = tempfile.mkdtemp(prefix="svelka-tui-leak-")
    cleanup_home = True
os.makedirs(os.path.join(home, ".svelka"), exist_ok=True)

def log(msg):
    line = f"{int(time.time()*1000)} {msg}"
    with open(OUT_LOG, "a") as f:
        f.write(line + "\n")
    sys.stderr.write(line + "\n")

def sample(pid):
    out = subprocess.run(["ps", "-o", "rss=", "-o", "%cpu=", "-p", str(pid)],
                         capture_output=True, text=True).stdout.strip()
    parts = out.split()
    if len(parts) < 2:
        return 0, 0.0
    return int(parts[0]) // 1024, float(parts[1])

def drain(fd, into):
    try:
        while True:
            r, _, _ = select.select([fd], [], [], 0)
            if not r:
                break
            data = os.read(fd, 65536)
            if not data:
                break
            into.append(data)
            # Keep only a bounded terminal tail; the harness must not add its own
            # unbounded RAM pressure while measuring the TUI child.
            total = sum(len(chunk) for chunk in into)
            while total > 65536 and into:
                total -= len(into.pop(0))
    except OSError:
        pass

def main():
    log(f"== start phases={PHASES} tokens={TOKENS} home={home}")
    mock_env = {
        **os.environ,
        "BENCH_PORT": str(PORT),
        "BENCH_TOKENS": str(TOKENS),
        "BENCH_DELAY_MS": os.environ.get("MOCK_DELAY_MS", "4"),
    }
    mock = subprocess.Popen(
        [sys.executable, os.path.join(PROJECT, "scripts/bench-mock-llm.py")],
        cwd=PROJECT, env=mock_env, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    deadline = time.time() + 5
    while time.time() < deadline:
        if mock.poll() is not None:
            raise RuntimeError("mock LLM exited before the stress test")
        try:
            with socket.create_connection(("127.0.0.1", PORT), timeout=0.2):
                break
        except OSError:
            time.sleep(0.05)
    else:
        mock.terminate()
        raise RuntimeError("mock LLM did not become reachable")
    master, slave = pty.openpty()
    os.set_blocking(master, False)
    env = {
        **os.environ,
        "HOME": home,
        "SVELKA_HOME": home,
        "SVELKA_RUNTIME_HOME": home,
        "SVELKA_PROVIDER": "custom",
        "CUSTOM_LLM_BASE_URL": f"http://localhost:{PORT}/v1",
        "OPENAI_API_KEY": "sk-mock",
        "SVELKA_MODEL": "mock-model",
        "SVELKA_PERMISSION_MODE": "bypassPermissions",
        "SVELKA_NO_EMAIL_GATE": "1",
        "SVELKA_DISABLE_TELEMETRY": "1",
        "SVELKA_DEBUG_PROVIDER": "1",
        "SVELKA_MEMORY_PER_TURN": "0",
        "SVELKA_MEMORY_WRITEBACK": "0",
        "SVELKA_MEMORY_FEEDBACK": "0",
        "TERM": "xterm-256color",
        "COLUMNS": "120",
        "LINES": "40",
        "NO_COLOR": "1",
    }
    extra = os.environ.get("LEAK_BUN_FLAGS", "").split()
    proc = subprocess.Popen(
        ["bun", *extra, "run", "bin/svelka.ts"],
        cwd=PROJECT, env=env, stdin=slave, stdout=slave, stderr=slave,
        start_new_session=True,
    )
    os.close(slave)
    log(f"== child pid={proc.pid}")
    captured = []
    t0 = time.time()
    hard_deadline = t0 + SECONDS
    start_ms = int(t0 * 1000)
    last_log = [0]

    def phase(do, duration):
        end = min(time.time() + duration, hard_deadline)
        while time.time() < end and proc.poll() is None:
            now_ms = int(time.time() * 1000)
            if now_ms - last_log[0] >= 200:
                rss, cpu = sample(proc.pid)
                with open(OUT_LOG, "a") as f:
                    f.write(f"t={now_ms-start_ms} rss={rss} cpu={cpu:.1f}\n")
                last_log[0] = now_ms
            drain(master, captured)
            do()
            time.sleep(0.001)

    def safe_write(data):
        try:
            return os.write(master, data)
        except (BlockingIOError, OSError):
            # A PTY flood is allowed to drop synthetic mouse events; blocking the
            # harness would stop RSS sampling and turn a stress run into a false hang.
            drain(master, captured)
            return 0

    def dump_tail(tag):
        drain(master, captured)
        tail = b"".join(captured).decode("utf-8", "replace")
        vis = tail.replace("\x1b", "<ESC>")[-1200:]
        with open(OUT_LOG, "a") as f:
            f.write(f"== tail[{tag}]: {vis}\n")
        log(f"== dumped tail[{tag}]")

    try:
        # Let the TUI boot + render. A fresh HOME does a slow first bootstrap
        # (registry + system prompt), give it enough room before typing.
        time.sleep(8.0)
        dump_tail("boot")
        # Input is only delivered once the composer ('❯') has rendered; anything
        # typed before that is swallowed by the TUI's early-input capture. Wait
        # for the prompt, then send plain text (no bracketed paste, which breaks
        # the submit path in the pty).
        def wait_for_composer(timeout=30.0):
            if os.environ.get("LEAK_NO_WAIT") == "1":
                time.sleep(3.0)
                return True
            t0 = time.time()
            while time.time() - t0 < timeout:
                drain(master, captured)
                screen = b"".join(captured).decode("utf-8", "replace")
                # Legacy React uses ❯; the immediate-mode shell uses a block
                # cursor next to its Implement placeholder.
                if "❯" in screen or "Implement {feature}" in screen:
                    return True
                time.sleep(0.1)
            return False

        if not wait_for_composer():
            raise RuntimeError("composer never rendered; refusing a false stress result")
        time.sleep(1.0)
        drain(master, captured)
        # One real left-button drag: press, N held-button motions, release.
        # Button 35 is passive hover and never exercises selection/copy.
        def flood_motion(n=50):
            safe_write(b"\x1b[<0;5;2M")
            for i in range(n):
                x = 5 + (i % 100)
                y = 2 + (i % 30)
                safe_write(f"\x1b[<32;{x};{y}M".encode())
            safe_write(f"\x1b[<0;{x};{y}m".encode())

        # Wheel down/up over the transcript region.
        def flood_wheel(n=30, x=60):
            for i in range(n):
                btn = 64 if i % 2 == 0 else 65  # 64 = wheel up, 65 = wheel down
                safe_write(f"\x1b[<{btn};{x};12M".encode())

        def idle():
            time.sleep(0.02)

        def do_nothing():
            pass

        if "idle" in PHASES:
            log("== phase idle (steady renders)")
            phase(idle, 5)

        if "motion" in PHASES:
            log("== phase motion (SGR motion flood)")
            phase(lambda: flood_motion(80), 8)

        if "wheel" in PHASES:
            log("== phase wheel (scroll flood -> drain path)")
            phase(lambda: flood_wheel(50), 8)

        if "stream" in PHASES:
            log("== phase stream (type prompt, mock streams)")
            # Text and Enter must arrive as separate writes: a trailing \r glued
            # onto the same chunk is not seen as a submit in the pty.
            safe_write(b"Tell me about the history of computing, in great detail.")
            time.sleep(0.3)
            safe_write(b"\r")
            time.sleep(3.0)
            dump_tail("after-type")
            time.sleep(1.0)
            try:
                st = subprocess.run(["curl", "-s", f"http://localhost:{PORT}/stats"],
                                    capture_output=True, text=True, timeout=5).stdout
                log(f"== mock stats: {st}")
                if '"requests": 0' in st:
                    raise RuntimeError("mock received no completion request")
            except Exception as e:
                log(f"== mock stats error: {e}")
                raise
            phase(do_nothing, int(os.environ.get("LEAK_STREAM_SECONDS", "10")))

        if "mix" in PHASES:
            log("== phase mix (stream + motion + wheel together)")
            safe_write(b"Now write a very long essay about quantum computing.")
            time.sleep(0.3)
            safe_write(b"\r")
            time.sleep(0.5)
            def mix():
                flood_motion(40)
                flood_wheel(20)
            phase(mix, 20)

        settle_seconds = int(os.environ.get("LEAK_SETTLE_SECONDS", "10"))
        if settle_seconds > 0 and time.time() < hard_deadline:
            log("== phase settle (completed stream, idle GC window)")
            settle_deadline = min(time.time() + settle_seconds, hard_deadline)
            while time.time() < settle_deadline and proc.poll() is None:
                phase(idle, min(1.0, settle_deadline - time.time()))
            try:
                st = subprocess.run(["curl", "-s", f"http://localhost:{PORT}/stats"],
                                    capture_output=True, text=True, timeout=5).stdout
                log(f"== settled mock stats: {st}")
            except Exception as e:
                log(f"== settled mock stats error: {e}")
                raise

        rss, cpu = sample(proc.pid)
        log(f"== final rss={rss} cpu={cpu}")
    finally:
        try:
            safe_write(b"\x03")  # Ctrl+C
        except OSError:
            pass
        time.sleep(1.0)
        if proc.poll() is None:
            try:
                safe_write(b"\x03")
            except OSError:
                pass
            time.sleep(0.3)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
        os.close(master)
        mock.terminate()
        try:
            mock.wait(timeout=2)
        except subprocess.TimeoutExpired:
            mock.kill()
        if cleanup_home:
            shutil.rmtree(home, ignore_errors=True)
    log("== done")

if __name__ == "__main__":
    main()
