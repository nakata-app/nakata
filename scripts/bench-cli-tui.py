#!/usr/bin/env python3
"""Measure a terminal CLI and its complete process tree under the same PTY."""

import json
import os
import pty
import select
import subprocess
import sys
import time


COMMANDS = {
    "svelka": ["./svelka"],
    "opencode": ["/opt/homebrew/bin/opencode"],
}
PROJECT = "/Users/macmini/Projects/svelka-work"


def process_tree_sample(root_pid):
    output = subprocess.run(
        ["ps", "-axo", "pid=,ppid=,rss=,%cpu="],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    rows = []
    for line in output.splitlines():
        parts = line.split()
        if len(parts) == 4:
            rows.append(tuple(map(float, parts)))
    descendants = {root_pid}
    changed = True
    while changed:
        changed = False
        for pid, ppid, _, _ in rows:
            if int(ppid) in descendants and int(pid) not in descendants:
                descendants.add(int(pid))
                changed = True
    selected = [row for row in rows if int(row[0]) in descendants]
    return {
        "processes": len(selected),
        "rss_mb": round(sum(row[2] for row in selected) / 1024, 1),
        "cpu_pct": round(sum(row[3] for row in selected), 1),
    }


def drain(fd):
    count = 0
    while select.select([fd], [], [], 0)[0]:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        count += len(data)
    return count


def main():
    name = os.environ.get("BENCH_CLI", "svelka")
    if name not in COMMANDS:
        raise SystemExit(f"BENCH_CLI must be one of: {', '.join(COMMANDS)}")
    seconds = int(os.environ.get("BENCH_SECONDS", "20"))
    submit = os.environ.get("BENCH_SUBMIT") == "1"
    port = os.environ.get("BENCH_PORT", "28947")
    master, slave = pty.openpty()
    env = {
        **os.environ,
        "TERM": "xterm-256color",
        "COLUMNS": "120",
        "LINES": "40",
        "NO_COLOR": "1",
        "SVELKA_NO_EMAIL_GATE": "1",
        "SVELKA_DISABLE_TELEMETRY": "1",
    }
    if name == "svelka":
        env.update({
            "HOME": "/private/tmp/svelka-bench/svelka-home",
            "SVELKA_HOME": "/private/tmp/svelka-bench/svelka-home",
            "SVELKA_PROVIDER": "custom",
            "CUSTOM_LLM_BASE_URL": f"http://127.0.0.1:{port}/v1",
            "OPENAI_API_KEY": "sk-local-benchmark",
            "SVELKA_MODEL": "mock-model",
            "SVELKA_PERMISSION_MODE": "bypassPermissions",
            "SVELKA_MEMORY_PER_TURN": "0",
            "SVELKA_MEMORY_WRITEBACK": "0",
            "SVELKA_MEMORY_FEEDBACK": "0",
        })
    else:
        env.update({
            "HOME": "/private/tmp/svelka-bench",
            "LOCAL_ENDPOINT": f"http://127.0.0.1:{port}/v1",
            "HTTP_PROXY": "http://127.0.0.1:9",
            "HTTPS_PROXY": "http://127.0.0.1:9",
            "NO_PROXY": "127.0.0.1,localhost",
        })
    proc = subprocess.Popen(
        COMMANDS[name],
        cwd=PROJECT,
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        start_new_session=True,
    )
    os.close(slave)
    started = time.monotonic()
    next_sample = started
    output_bytes = 0
    samples = []
    typed = False
    try:
        while proc.poll() is None and time.monotonic() - started < seconds:
            output_bytes += drain(master)
            elapsed = time.monotonic() - started
            type_at = 5 if submit else seconds / 2
            if not typed and elapsed >= type_at:
                os.write(master, b"same benchmark prompt")
                if submit:
                    time.sleep(0.2)
                    os.write(master, b"\r")
                typed = True
            if time.monotonic() >= next_sample:
                sample = process_tree_sample(proc.pid)
                sample["seconds"] = round(elapsed, 1)
                sample["output_bytes"] = output_bytes
                samples.append(sample)
                next_sample += 1
            time.sleep(0.02)
    finally:
        try:
            os.write(master, b"\x03")
        except OSError:
            pass
        time.sleep(0.3)
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
        os.close(master)
    steady = samples[-5:] if len(samples) >= 5 else samples
    result = {
        "cli": name,
        "seconds": seconds,
        "submitted": submit,
        "samples": samples,
        "steady_rss_mb": round(sum(x["rss_mb"] for x in steady) / len(steady), 1),
        "steady_cpu_pct": round(sum(x["cpu_pct"] for x in steady) / len(steady), 1),
        "terminal_output_bytes": output_bytes,
    }
    json.dump(result, sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
