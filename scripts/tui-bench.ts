#!/usr/bin/env bun

// TUI benchmark v1: measures INTERACTIVE svelka, not one-shot headless.
// Spawns the real TUI under a PTY (python pty stdlib, no extra deps),
// types fixed prompts, and records wall-clock UX metrics per turn:
//
//   startupMs    spawn -> first painted bytes
//   firstByteMs  Enter -> first output bytes (re-render + first tokens)
//   turnMs       Enter -> frame-text growth quiescence (settleMs, min 2s).
//                  Growth = frame getting LONGER; idle mascot blink and the
//                  busy spinner repaint same-length frames, so they are ignored.
//                  v1 limit: answers that scroll a full 30-row screen plateau
//                  in length, so keep tasks short.
//   qualityPass  expect substring present in final visible text
//
// Usage:
//   bun run scripts/tui-bench.ts
//   bun run scripts/tui-bench.ts --model ollama/glm-5.2 --dry-run
//   TUI_BENCH_SVELKA_BIN=~/bin/svelka bun run scripts/tui-bench.ts
//
// Env:
//   TUI_BENCH_SVELKA_BIN  svelka binary (default $HOME/bin/svelka)
//   TUI_BENCH_MODEL       model id (default tencent/hy3:free, same as cli-harness)
//
// Notes and limits (v1 heuristics, read before quoting numbers):
// - firstByteMs includes the TUI re-render of the composer, not pure model TTFT.
// - turn end = output quiescence, not a semantic "done" signal.
// - Runs in a temp cwd but the REAL home (so provider config resolves).
//   Side effect: one bench session lands in your shell history.
// - PTY size fixed at 100x30; results are machine- and model-specific.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

type Task = { id: string; prompt: string; expect: string; score: boolean };

const DEFAULT_TASKS: Task[] = [
	{ id: "ping", prompt: "Reply with exactly one word: pong", expect: "pong", score: true },
	{ id: "arith", prompt: "What is 17 * 19? Reply with only the integer, nothing else.", expect: "323", score: true },
];

// TUI ignores --model (headless-only flag); runTasks (with explicit /model
// switch first) is built after arg parsing below.

const argv = process.argv.slice(2);
let model = process.env.TUI_BENCH_MODEL ?? "tencent/hy3:free";
let outRoot = "";
let settleMs = 4000;
let taskTimeoutMs = 180_000;
let dryRun = false;
let coding = false;
for (let i = 0; i < argv.length; i++) {
	const a = argv[i];
	if (a === "--model") model = argv[++i] ?? model;
	else if (a.startsWith("--model=")) model = a.slice("--model=".length);
	else if (a === "--out") outRoot = argv[++i] ?? outRoot;
	else if (a.startsWith("--out=")) outRoot = a.slice("--out=".length);
	else if (a === "--settle") settleMs = Number(argv[++i] ?? settleMs);
	else if (a === "--task-timeout") taskTimeoutMs = Number(argv[++i] ?? taskTimeoutMs);
	else if (a === "--dry-run") dryRun = true;
	else if (a === "--coding") coding = true;
	else {
		console.error(`unknown arg: ${a}`);
		process.exit(2);
	}
}

const modelSwitch: Task[] =
	model === "default" ? [] : [{ id: "model", prompt: `/model ${model}`, expect: "", score: false }];
const codingTasks: Task[] = [{
	id: "micro-edit",
	prompt: 'In login.ts, add an exported function skipUpdateLabel() that returns exactly "Skip update?". This is a tiny local edit. Inspect only what is necessary, edit the file, run the smallest relevant verification, then finish. Do not run repository-wide tests.',
	expect: "Skip update?",
	score: false,
}];
const runTasks: Task[] = [...modelSwitch, ...(coding ? codingTasks : DEFAULT_TASKS)];

const svelkaBin = process.env.TUI_BENCH_SVELKA_BIN ?? join(homedir(), "bin", "svelka");
if (!existsSync(svelkaBin)) {
	console.error(`svelka binary not found: ${svelkaBin}`);
	process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
if (!outRoot) outRoot = join(process.cwd(), "cli-harness-results", `tui-bench-${stamp}`);
mkdirSync(outRoot, { recursive: true });
const workdir = mkdtempSync(join(tmpdir(), "tui-bench-cwd-"));
if (coding) writeFileSync(join(workdir, "login.ts"), 'export function loginLabel() { return "Login"; }\n');
const eventsPath = join(outRoot, "events.jsonl");
const rawPath = join(outRoot, "raw.log");

console.log(`tui-bench: model=${model} tasks=${runTasks.map((t) => t.id).join(",")} out=${outRoot}`);
if (dryRun) {
	console.log("dry-run: no PTY spawned.");
	process.exit(0);
}

// Python PTY driver: accurate timestamps need to live next to the read loop,
// so the driver owns timing and emits markers; analysis happens below in TS.
const driver = `
import base64, fcntl, json, os, pty, re, select, signal, struct, sys, termios, time

cmd = json.loads(os.environ["TUI_BENCH_CMD"])
cwd = os.environ["TUI_BENCH_CWD"]
tasks = json.loads(os.environ["TUI_BENCH_TASKS"])
settle_s = float(os.environ["TUI_BENCH_SETTLE_MS"]) / 1000.0
task_timeout = float(os.environ["TUI_BENCH_TASK_TIMEOUT_MS"]) / 1000.0
events_path = os.environ["TUI_BENCH_EVENTS"]
raw_path = os.environ["TUI_BENCH_RAW"]
cols = int(os.environ.get("TUI_BENCH_COLS", "100"))
rows = int(os.environ.get("TUI_BENCH_ROWS", "30"))

t0 = time.monotonic()
ev_file = open(events_path, "w")
raw_file = open(raw_path, "wb")

def emit(obj):
    obj["t_ms"] = int((time.monotonic() - t0) * 1000)
    ev_file.write(json.dumps(obj) + "\\n")
    ev_file.flush()

def read_chunk(fd, timeout):
    r, _, _ = select.select([fd], [], [], timeout)
    if not r:
        return None
    try:
        return os.read(fd, 65536)
    except OSError:
        return b""

pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvp(cmd[0], cmd)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
flags = fcntl.fcntl(fd, fcntl.F_GETFL)
fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

def drain_until(pred, timeout, poll=0.05):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(poll)
    return False

# startup: wait for first painted bytes
saw_output = []
end = time.monotonic() + 60
while time.monotonic() < end:
    d = read_chunk(fd, 0.2)
    if d:
        saw_output.append(True)
        emit({"type": "data", "d": base64.b64encode(d).decode()})
        raw_file.write(d)
        break
emit({"type": "marker", "name": "startup", "saw_output": bool(saw_output)})
time.sleep(1.0)
# Bounded flush: idle mascot animation repaints forever, so cap it.
# Then one Enter to dismiss any splash/picker that may hold focus.
flush_end = time.monotonic() + 6.0
while time.monotonic() < flush_end:
    d = read_chunk(fd, 0.3)
    if not d:
        break
    emit({"type": "data", "d": base64.b64encode(d).decode()})
    raw_file.write(d)
try:
    os.write(fd, b"\\r")
except OSError:
    pass
time.sleep(1.0)

_esc = chr(27)
_bel = chr(7)
_ctrl = "".join(chr(c) for c in range(32) if c not in (9, 10, 13))

def _strip_ansi(s):
    out = []
    i, n = 0, len(s)
    while i < n:
        ch = s[i]
        if ch == _esc:
            i += 1
            if i < n and s[i] == "[":
                i += 1
                while i < n and (s[i].isdigit() or s[i] in ";?"):
                    i += 1
                i += 1
            elif i < n and s[i] == "]":
                i += 1
                while i < n and s[i] != _bel:
                    i += 1
                i += 1
            elif i < n and s[i] in "()#":
                i += 2
            else:
                i += 1
        elif ch in _ctrl:
            i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)

def frame_text(data):
    s = _strip_ansi(data.decode("utf8", "replace"))
    s = s.replace("\\r\\n", "\\n")
    parts = [p for p in s.split("\\r") if p.strip()]
    return parts[-1] if parts else ""

def write_slow(s):
    for ch in s:
        os.write(fd, ch.encode())
        time.sleep(0.008)

try:
    for task in tasks:
        emit({"type": "marker", "name": "submit", "task": task["id"]})
        write_slow(task["prompt"])
        os.write(fd, b"\\r")
        t_submit = time.monotonic()
        last_growth = t_submit
        max_frame = 0
        timed_out = False
        end = t_submit + task_timeout
        while time.monotonic() < end:
            d = read_chunk(fd, 0.2)
            if d:
                emit({"type": "data", "d": base64.b64encode(d).decode()})
                if raw_file.tell() < 25_000_000:
                    raw_file.write(d)
                # Growth = frame text getting LONGER. Idle animation (mascot
                # blink, spinner) repaints same-length frames, so it is ignored.
                frame = frame_text(d)
                # Busy spinner ("Working") repaints same-length frames during
                # thinking; treat it as activity so reasoning models are not
                # cut off mid-thought.
                if len(frame) > max_frame or "Working ·" in frame:
                    max_frame = max(max_frame, len(frame))
                    last_growth = time.monotonic()
            if time.monotonic() - last_growth >= settle_s and time.monotonic() - t_submit > 2.0:
                break
        if time.monotonic() >= end:
            timed_out = True
        if time.monotonic() >= end:
            timed_out = True
        emit({"type": "marker", "name": "settled" if not timed_out else "timeout", "task": task["id"]})
        time.sleep(0.5)
    # quit: slash-exit, then Ctrl-C, then kill if needed
    try:
        os.write(fd, b"/exit\\r")
    except OSError:
        pass
    time.sleep(2.0)
    try:
        os.write(fd, b"\\x03")
    except OSError:
        pass
    time.sleep(1.0)
finally:
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        while True:
            d = read_chunk(fd, 0.2)
            if not d:
                break
            emit({"type": "data", "d": base64.b64encode(d).decode()})
            raw_file.write(d)
    except OSError:
        pass
    ev_file.close()
    raw_file.close()
`;

const driverPath = join(outRoot, "driver.py");
writeFileSync(driverPath, driver);

const env = {
	...process.env,
	TUI_BENCH_CMD: JSON.stringify([svelkaBin, "--full", "--model", model, "--permission-mode", "dontAsk"]),
	TUI_BENCH_CWD: workdir,
	TUI_BENCH_TASKS: JSON.stringify(runTasks),
	TUI_BENCH_SETTLE_MS: String(settleMs),
	TUI_BENCH_TASK_TIMEOUT_MS: String(taskTimeoutMs),
	TUI_BENCH_EVENTS: eventsPath,
	TUI_BENCH_RAW: rawPath,
	TUI_BENCH_COLS: "100",
	TUI_BENCH_ROWS: "30",
	TERM: "xterm-256color",
};

const r = spawnSync("python3", [driverPath], { env, stdio: "inherit", timeout: taskTimeoutMs * runTasks.length + 120_000 });
if (r.error) {
	console.error(`driver failed: ${String(r.error)}`);
	process.exit(1);
}

// Analysis: replay events, strip ANSI, compute per-turn metrics.
const stripAnsi = (s: string) =>
	s
		.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[()#][0-9A-B]/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

type Ev = { t_ms: number; type: string; d?: string; name?: string; task?: string };
const events: Ev[] = readFileSync(eventsPath, "utf8")
	.split("\n")
	.filter(Boolean)
	.map((l) => JSON.parse(l) as Ev);

const startupEv = events.find((e) => e.type === "marker" && e.name === "startup");
const firstData = events.find((e) => e.type === "data");
const startupMs = startupEv && firstData ? Math.max(0, firstData.t_ms) : null;

const frameOf = (raw: string) => {
	const s = stripAnsi(raw).replace(/\r\n/g, "\n");
	const parts = s.split("\r").filter((p) => p.trim());
	return parts.length ? parts[parts.length - 1] : "";
};

type Row = {
	id: string;
	submitMs: number | null;
	firstByteMs: number | null;
	turnMs: number | null;
	busyMs: number | null;
	timedOut: boolean;
	qualityPass: boolean | null;
	bytesOut: number;
};
const rows: Row[] = [];
let cur: Row | null = null;
let visible = "";
let maxFrame = 0;
let lastGrowth = 0;
let lastBusy = 0;
let submitVisibleLen = 0;
let submitPromptLen = 0;
for (const e of events) {
	if (e.type === "marker" && e.name === "submit") {
		cur = { id: e.task ?? "?", submitMs: e.t_ms, firstByteMs: null, turnMs: null, busyMs: null, timedOut: false, qualityPass: null, bytesOut: 0 };
		rows.push(cur);
		maxFrame = 0;
		lastGrowth = e.t_ms;
		lastBusy = 0;
		submitVisibleLen = visible.length;
		submitPromptLen = runTasks.find((t) => t.id === cur!.id)?.prompt.length ?? 0;
	} else if (e.type === "data" && e.d) {
		const buf = Buffer.from(e.d, "base64");
		const text = buf.toString("utf8");
		if (cur && cur.submitMs !== null) {
			if (cur.firstByteMs === null && e.t_ms > cur.submitMs) cur.firstByteMs = e.t_ms - cur.submitMs;
			cur.bytesOut += buf.length;
			const frame = frameOf(text);
			if (frame.length > maxFrame) {
				maxFrame = frame.length;
				lastGrowth = e.t_ms;
			}
			if (frame.includes("Working ·")) lastBusy = e.t_ms;
		}
		visible += stripAnsi(text);
		if (visible.length > 200_000) visible = visible.slice(-100_000);
	} else if (e.type === "marker" && (e.name === "settled" || e.name === "timeout") && cur && cur.submitMs !== null) {
		const end = Math.max(lastGrowth, lastBusy, cur.submitMs);
		cur.turnMs = end - cur.submitMs;
		cur.busyMs = lastBusy > cur.submitMs ? lastBusy - cur.submitMs : 0;
		cur.timedOut = e.name === "timeout";
		const task = runTasks.find((t) => t.id === cur!.id);
		// Quality window starts past the typed echo of our own prompt,
		// otherwise the prompt text itself ("pong") would fake a pass.
		const answerZone = visible.slice(submitVisibleLen + submitPromptLen + 300);
		const zone = answerZone.slice(-20_000);
		const expectFound = task ? zone.toLowerCase().includes(task.expect.toLowerCase()) : false;
		const failed = /error:|failed ·|failed|api key/i.test(zone);
		cur.qualityPass = task && task.score ? expectFound && !failed : null;
	}
}

const modelHits = visible.match(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.:-]+)\s*›/g) ?? [];
const actualModel = modelHits.length ? modelHits[modelHits.length - 1].replace(/\s*›\s*$/, "") : null;

const codingPass = coding ? (() => {
	try { return /export\s+function\s+skipUpdateLabel\s*\(\)\s*\{[^}]*return\s+["']Skip update\?["']/.test(readFileSync(join(workdir, "login.ts"), "utf8")); }
	catch { return false; }
})() : null;
const summary = {
	created: new Date().toISOString(),
	mode: coding ? "coding" : "qa",
	codingPass,
	cli: "svelka-tui",
	requestedModel: model,
	actualModel,
	pty: "100x30",
	settleMs,
	startupMs,
	tasks: rows,
	eventsFile: eventsPath,
	rawLog: rawPath,
	cwd: workdir,
};
writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 2));

console.log(`\nmodel: requested=${model} actual=${actualModel ?? "?"}`);
console.log("\n| case | quality | first-byte | turn | busy | bytes |");
console.log("|------|---------|------------|------|------|-------|");
for (const row of rows) {
	console.log(
		`| ${row.id} | ${row.timedOut ? "timeout" : row.qualityPass === null ? "-" : row.qualityPass ? "pass" : "fail"} | ${row.firstByteMs ?? "?"}ms | ${row.turnMs ?? "?"}ms | ${row.busyMs ?? "?"}ms | ${row.bytesOut} |`,
	);
}
console.log(`\nstartup: ${startupMs ?? "?"}ms`);
console.log(`summary: ${join(outRoot, "summary.json")}`);
