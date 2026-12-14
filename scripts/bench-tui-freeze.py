#!/usr/bin/env python3
"""Gercek TUI streaming freeze/RSS benchmark (headless DEGIL, PTY altinda canli TUI).

Senin gordugun problem (K-donma, freeze, SIGKILL) sadece gercek interaktif TUI'de,
streaming yuku altinda cikiyor. Bu harness onu olcer:
  1. Mock LLM sunucusunu baslatir (bench-mock-llm.py) - token token akar.
  2. svelka.real'i PTY altinda boot eder (SVELKA_TUI ile React VEYA Solid).
  3. Prompt yazar + submit eder, stream'i tuketir.
  4. Byte-akis DURAKLAMALARINI (freeze gap) olcer: ardisik cikti arasi max bosluk,
     >500ms bosluk sayisi. K-donma varsa max_gap ~1500ms cikar; Solid'de ~50ms.
  5. RSS zaman serisi (process tree) - SIGKILL/OOM riski gorunur.

Kullanim:
  SVELKA_BIN=~/bin/svelka.real BENCH_TUI=solid python3 scripts/bench-tui-freeze.py
  SVELKA_BIN=~/bin/svelka.real BENCH_TUI=react python3 scripts/bench-tui-freeze.py
"""
import hashlib
import fcntl
import json
import os
import pty
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import termios
import time

PROJECT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
BIN = os.path.expanduser(os.environ.get("SVELKA_BIN", "~/bin/svelka.bin"))
TUI = os.environ.get("BENCH_TUI", "react")
PORT = os.environ.get("BENCH_PORT", "28947")
SECONDS = int(os.environ.get("BENCH_SECONDS", "25"))
COLS = int(os.environ.get("BENCH_COLS", "120"))
ROWS = int(os.environ.get("BENCH_ROWS", "40"))
GAP_MS = float(os.environ.get("BENCH_GAP_MS", "500"))  # bu ustu = freeze sayilir
SHUTDOWN = os.environ.get("BENCH_SHUTDOWN", "ctrl-c")
BUN_FLAGS = os.environ.get("BENCH_BUN_FLAGS", "--smol").split()
ANSI_RE = re.compile(r"\x1b(?:\][^\x07]*(?:\x07|$)|\[[0-?]*[ -/]*[@-~]|.)")
TOKEN_RE = re.compile(r"BENCHTOKEN(\d{6})Z")


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def wait_for_port(process, port, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            output = process.stdout.read() if process.stdout else ""
            raise RuntimeError(f"mock LLM exited early: {output.strip()}")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return
        except OSError:
            time.sleep(0.05)
    raise RuntimeError("mock LLM did not start")


def process_tree_rss(root_pid):
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,rss="],
                         capture_output=True, text=True, check=False).stdout
    rows = []
    for line in out.splitlines():
        p = line.split()
        if len(p) == 3:
            rows.append((int(p[0]), int(p[1]), int(p[2])))
    desc = {root_pid}
    changed = True
    while changed:
        changed = False
        for pid, ppid, _ in rows:
            if ppid in desc and pid not in desc:
                desc.add(pid); changed = True
    return round(sum(r[2] for r in rows if r[0] in desc) / 1024, 1)


def main():
    if not os.path.isfile(BIN):
        raise SystemExit(f"benchmark binary not found: {BIN}")
    home = "/private/tmp/svelka-bench/svelka-home"
    os.makedirs(home, exist_ok=True)
    mock_env = {
        **os.environ,
        "BENCH_PORT": PORT,
        "BENCH_TOKENS": os.environ.get("BENCH_TOKENS", "2000"),
        "BENCH_DELAY_MS": os.environ.get("BENCH_DELAY_MS", "8"),
        "BENCH_MARKED_TOKENS": "1",
    }
    mock = subprocess.Popen(
        [sys.executable, os.path.join(PROJECT, "scripts/bench-mock-llm.py")],
        cwd=PROJECT,
        env=mock_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    wait_for_port(mock, int(PORT))
    env = {
        **os.environ,
        "TERM": "xterm-256color", "COLUMNS": str(COLS), "LINES": str(ROWS), "NO_COLOR": "1",
        "SVELKA_NO_EMAIL_GATE": "1", "SVELKA_DISABLE_TELEMETRY": "1",
        "SVELKA_TUI": TUI,
        "HOME": home,
        "SVELKA_HOME": home,
        "SVELKA_RUNTIME_HOME": home,
        "SVELKA_PROVIDER": "custom",
        "CUSTOM_LLM_BASE_URL": f"http://127.0.0.1:{PORT}/v1",
        "OPENAI_API_KEY": "sk-local-benchmark", "SVELKA_MODEL": "mock-model",
        "SVELKA_PERMISSION_MODE": "bypassPermissions",
        "SVELKA_MEMORY_PER_TURN": "0",
        "SVELKA_MEMORY_WRITEBACK": "0",
        "SVELKA_MEMORY_FEEDBACK": "0",
    }
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    proc = subprocess.Popen([BIN, *BUN_FLAGS], cwd=PROJECT, env=env,
                            stdin=slave, stdout=slave, stderr=slave,
                            start_new_session=True)
    os.close(slave)
    started = time.monotonic()
    next_sample = started + 1
    rss_series = []
    peak_rss = 0.0
    typed = False
    submitted_at = None
    first_visible_at = None
    last_progress_t = None
    gaps = []  # (t_rel, gap_ms) yeni cevap tokeni renderlari arasinda
    marker_buffer = ""
    max_marker = -1
    progress_events = 0
    total_bytes = 0
    hard_killed = False
    term_sent = False
    try:
        while proc.poll() is None and time.monotonic() - started < SECONDS:
            r = select.select([master], [], [], 0.02)[0]
            now = time.monotonic()
            if r:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    break
                if data:
                    total_bytes += len(data)
                    if typed:
                        clean = ANSI_RE.sub("", data.decode("utf8", "ignore"))
                        marker_buffer = (marker_buffer + clean)[-200_000:]
                        seen = [int(m.group(1)) for m in TOKEN_RE.finditer(marker_buffer)]
                        newest = max(seen, default=max_marker)
                        if newest > max_marker:
                            if first_visible_at is None:
                                first_visible_at = now
                            max_marker = newest
                            progress_events += 1
                            if last_progress_t is not None:
                                gap_ms = (now - last_progress_t) * 1000
                                gaps.append((round(now - started, 2), round(gap_ms, 1)))
                            last_progress_t = now
            # 4sn'de prompt yaz + submit
            if not typed and now - started >= 4:
                os.write(master, b"streaming freeze benchmark prompt lutfen uzun cevap ver")
                time.sleep(0.15)
                os.write(master, b"\r")
                submitted_at = time.monotonic()
                typed = True
            if now >= next_sample:
                rss = process_tree_rss(proc.pid)
                peak_rss = max(peak_rss, rss)
                rss_series.append({"t": round(now - started, 1), "rss_mb": rss})
                next_sample += 1
    finally:
        if SHUTDOWN == "sigterm":
            os.killpg(proc.pid, signal.SIGTERM)
            term_sent = True
        else:
            for _ in range(2):
                try:
                    os.write(master, b"\x03")
                except OSError:
                    break
                time.sleep(0.2)
        graceful_deadline = time.monotonic() + 3
        while proc.poll() is None and time.monotonic() < graceful_deadline:
            try:
                if select.select([master], [], [], 0.05)[0]:
                    os.read(master, 65536)
            except OSError:
                break
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            term_sent = True
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=2)
            hard_killed = True
        rc = proc.returncode
        os.close(master)
        mock.terminate()
        try:
            mock.wait(timeout=2)
        except subprocess.TimeoutExpired:
            mock.kill()
            mock.wait(timeout=2)

    # Freeze analizi
    stream_gaps = [g for _, g in gaps]
    big = [(t, g) for t, g in gaps if g >= GAP_MS]
    # Exit ledger: her cikis sinifi kayitli olmali (Task 8). Normal cikis
    # (ctrl-c) "signal" veya "normal" kaydi uretir; SIGKILL hic kayit uretmez
    # (bu da teshis). Ledger yoksa soak gecersiz sayilir.
    ledger_path = os.path.join(home, ".svelka", "exit-ledger.jsonl")
    ledger_records = []
    if os.path.isfile(ledger_path):
        try:
            with open(ledger_path, "r", encoding="utf8") as f:
                for line in f:
                    line = line.strip()
                    if line:
                        ledger_records.append(json.loads(line))
        except (OSError, ValueError):
            ledger_records = []
    result = {
        "tui_env_requested": TUI,
        "measurement_valid": max_marker >= 0,
        "bin": BIN,
        "bin_sha256": file_sha256(BIN),
        "bun_flags": BUN_FLAGS,
        "shutdown": SHUTDOWN,
        "seconds": SECONDS,
        "total_output_bytes": total_bytes,
        "rendered_token_max_index": max_marker,
        "submit_to_first_visible_ms": round((first_visible_at - submitted_at) * 1000, 1) if first_visible_at is not None and submitted_at is not None else None,
        "answer_progress_events": progress_events,
        "max_gap_ms": round(max(stream_gaps), 1) if stream_gaps else 0,
        "p95_gap_ms": round(sorted(stream_gaps)[int(len(stream_gaps) * 0.95)], 1) if stream_gaps else 0,
        "median_gap_ms": round(sorted(stream_gaps)[len(stream_gaps) // 2], 1) if stream_gaps else 0,
        "freeze_count_over_%dms" % int(GAP_MS): len(big),
        "freeze_samples": big[:8],
        "peak_rss_mb": peak_rss,
        "rss_series": rss_series,
        "exit_code": rc,
        "needed_sigterm": term_sent,
        "hard_killed": hard_killed,
        "exit_ledger_records": ledger_records,
    }
    json.dump(result, sys.stdout, indent=2)
    print()
    if max_marker < 0:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
