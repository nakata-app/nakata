import { beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "./bot.ts";
import { boardContext, postMessage, readBoard } from "./board.ts";
import { acquireRunLock, botSession, executeRun, routineContext, routinePrompt, runBotAsync } from "./execute.ts";
import { saveRun } from "./runs.ts";
import { decideApproval, listApprovals } from "./approvals.ts";
import { spawnSync } from "node:child_process";
import { runsDir } from "./runs.ts";
import { replyText } from "./inbox.ts";

// A stand-in for the headless CLI: prints stream-json like the real one.
const FAKE = `#!/bin/sh
case "$FAKE_MODE" in
  fail) echo "boom: provider down" >&2; exit 3 ;;
  ask)
    prev=""; policy=""
    for a in "$@"; do [ "$prev" = "--bot-policy" ] && policy="$a"; prev="$a"; done
    dir=$(sed -n 's/.*"approvalDir": "\\(.*\\)",/\\1/p' "$policy")
    mkdir -p "$dir"
    id="$NAKATA_BOT_RUN_ID-a1"
    printf '{"id":"%s","bot":"ops","runId":"%s","tool":"Bash","summary":"Bash: git push","input":"{}","why":"x","status":"pending","createdAt":"2026-10-30T00:00:00Z","expiresAt":"2999-01-01T00:00:00Z"}' "$id" "$NAKATA_BOT_RUN_ID" > "$dir/$id.json"
    while [ ! -f "$dir/$id.decision" ]; do sleep 0.1; done
    echo '{"type":"text","content":"approved and pushed"}'
    echo '{"type":"result","session_id":"s1","is_error":false}'
    exit 0 ;;
  git) echo hi > shell-made.txt; echo x >> tracked.txt; git add tracked.txt >/dev/null; git commit -qm edit >/dev/null; echo new > untracked.md ;;
  hang) sleep 30 ;;
esac
policy=""
prev=""
for a in "$@"; do [ "$prev" = "--bot-policy" ] && policy="$a"; prev="$a"; done
echo '{"type":"text","content":"checking"}'
echo '{"type":"tool_call","id":"c1","name":"Write","input":{"file_path":"'"$PWD"'/out.md","content":"x"}}'
echo '{"type":"tool_result","id":"c1","content":"ok","is_error":false}'
printf '{"type":"text","content":"%s via %s, policy=%s"}\\n' "$NAKATA_BOT_NAME" "$NAKATA_BOT_RUN_ID" "$( [ -f "$policy" ] && echo yes || echo no )"
echo '{"type":"result","session_id":"s1","is_error":false,"usage":{"input":10,"output":5}}'
`;

// No environment changes: every suite shares one bun process in the unit
// lane, so the fake agent and its mode are passed to each run explicitly.
let home = "";
let fake: string[] = [];
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "bot-exec-"));
	const bin = join(home, "fake-nakata");
	writeFileSync(bin, FAKE);
	chmodSync(bin, 0o755);
	fake = [bin];
});
const mode = (FAKE_MODE: string) => ({ command: fake, env: { FAKE_MODE } });
const script = (name: string, body: string) => {
	const bin = join(home, name);
	writeFileSync(bin, body);
	chmodSync(bin, 0o755);
	return [bin];
};

const bot = (overrides: Partial<Bot> = {}): Bot => ({ name: "ops", role: "r", rules: { do: ["Write"], ask: [], never: [] }, ...overrides });

test("a run is recorded end to end: events, tool calls, files, answer, policy, lock", async () => {
	const updates: string[] = [];
	const record = await executeRun(bot(), "do it", { trigger: "manual", home, command: fake, onUpdate: (r) => updates.push(r.status) });
	expect(record.status).toBe("ok");
	expect(record.result).toBe(`ops via ${record.id}, policy=yes`);
	expect(record.tools.map((t) => [t.name, t.ok])).toEqual([["Write", true]]);
	expect(record.files[0]!.mode).toBe("write");
	expect(record.files[0]!.path.endsWith("/bots/work/ops/out.md")).toBe(true);
	expect(record.usage).toEqual({ input: 10, output: 5 });
	expect(updates[0]).toBe("running");
	const dir = runsDir("ops", home);
	expect(readFileSync(join(dir, `${record.id}.events.jsonl`), "utf8").trim().split("\n").length).toBe(5);
	expect(JSON.parse(readFileSync(join(dir, `${record.id}.policy.json`), "utf8")).runId).toBe(record.id);
	expect(existsSync(join(dir, ".lock"))).toBe(false);
	expect(JSON.parse(readFileSync(join(home, ".nakata", "bots", "ops.last"), "utf8")).ok).toBe(true);
});

test("a busy bot skips instead of running twice; failures and timeouts are recorded", async () => {
	expect(acquireRunLock("ops", "20261030-000000-aaaa", home)).toBe(true); // held by this live process
	const skipped = await executeRun(bot(), "x", { trigger: "schedule", home, command: fake });
	expect(skipped.status).toBe("skipped");
	expect(skipped.error).toContain("already running");
	writeFileSync(join(runsDir("ops", home), ".lock"), JSON.stringify({ pid: 999_999_9 })); // dead holder
	const failed = await executeRun(bot(), "x", { trigger: "manual", home, ...mode("fail") });
	expect(failed.status).toBe("error");
	expect(failed.error).toContain("code 3");
	expect(failed.error).toContain("provider down");
	const slow = await executeRun(bot(), "x", { trigger: "manual", home, timeoutMs: 300, ...mode("hang") });
	expect(slow.status).toBe("timeout");
});

test("a hand-off run answers on the board; the asker sees it once, next run", async () => {
	mkdirSync(join(home, ".nakata", "bots"), { recursive: true });
	const task = postMessage({ from: "planner", to: "ops", kind: "task", text: "ship notes", hops: 1 }, home);
	const record = await executeRun(bot(), task.text, { trigger: "bot", from: "planner", replyTo: task.id, hops: 1, home, command: fake });
	const board = readBoard(home);
	expect(board.find((m) => m.id === task.id)!.status).toBe("done");
	const reply = board.find((m) => m.kind === "reply")!;
	expect([reply.from, reply.to, reply.replyTo, reply.text]).toEqual(["ops", "planner", task.id, record.result]);
	expect(boardContext("planner", home)).toContain(record.result);
	expect(boardContext("ops", home)).toBe("");
});

test("runBotAsync returns the one-line reply text", async () => {
	const out = await runBotAsync(bot(), "hello", { home, command: fake });
	expect(replyText(out)).toContain("ops via");
});

test("files a shell command changed in a git folder are in the audit too", async () => {
	const repo = join(home, "repo");
	mkdirSync(repo);
	const sh = (cmd: string) => spawnSync("sh", ["-c", cmd], { cwd: repo });
	sh("git init -q && git config user.email t@t && git config user.name t && echo a > tracked.txt && echo b > dirty-before.txt && git add tracked.txt && git commit -qm init");
	const record = await executeRun(bot({ cwd: repo }), "edit", { trigger: "manual", home, ...mode("git") });
	const viaGit = record.files.filter((f) => f.via === "git").map((f) => f.path.slice(f.path.lastIndexOf("/") + 1)).sort();
	expect(viaGit).toEqual(["shell-made.txt", "tracked.txt", "untracked.md"]);
	expect(record.files.find((f) => f.path.endsWith("out.md"))?.via).toBeUndefined(); // the tool-reported write stays
});

test("the run clock is held while an approval waits, then runs on", async () => {
	const approvals = join(home, ".nakata", "bots", "approvals");
	const limit = 1_000;
	const started = Date.now();
	const running = executeRun(bot(), "push", { trigger: "manual", home, timeoutMs: limit, ...mode("ask") });
	for (let i = 0; i < 250 && !listApprovals(approvals, { status: "pending" }).length; i++) await Bun.sleep(20);
	expect(listApprovals(approvals, { status: "pending" }).length).toBe(1);
	// Wait until well past the work limit, counted from the start of the run.
	await Bun.sleep(Math.max(0, started + limit * 2 - Date.now()));
	expect(listApprovals(approvals, { status: "pending" }).length).toBe(1);
	decideApproval(approvals, listApprovals(approvals)[0]!.id, "approve");
	const record = await running;
	expect(record.status).toBe("ok");
	expect(record.result).toBe("approved and pushed");
}, 20_000);

test("a bot in a shared folder resumes only its own session, never the folder's latest", () => {
	const shared = bot({ cwd: "/w/site" });
	expect(botSession(shared, "/w/site", home, () => true)).toBe("fresh");
	expect(botSession(bot(), join(home, ".nakata", "bots", "work", "ops"), home, () => true)).toBe("continue");
	const base = { bot: "ops", trigger: "manual" as const, message: "", status: "ok" as const, startedAt: "", tools: [], files: [], result: "" };
	saveRun({ ...base, id: "20261030-010000-aaaa", cwd: "/w/site", sessionId: "11111111-1111-4111-8111-111111111111" }, home);
	saveRun({ ...base, id: "20261030-020000-bbbb", cwd: "/w/other", sessionId: "22222222-2222-4222-8222-222222222222" }, home);
	expect(botSession(shared, "/w/site", home, () => true)).toEqual({ resume: "11111111-1111-4111-8111-111111111111" });
	expect(botSession(shared, "/w/site", home, () => false)).toBe("fresh"); // the session file is gone
});

test("multi-byte text split across output chunks arrives intact", async () => {
	const bin = join(home, "split-nakata");
	// "ş" is 0xC5 0x9F: emit its two bytes in separate writes.
	writeFileSync(bin, `#!/bin/sh\nprintf '{"type":"text","content":"ba\\305'\nsleep 0.2\nprintf '\\237ka"}\\n{"type":"result","session_id":"s","is_error":false}\\n'\n`);
	chmodSync(bin, 0o755);
	const record = await executeRun(bot(), "x", { trigger: "manual", home, command: [bin] });
	expect(record.result).toBe("başka");
});

test("routine runs start fresh with the last result as context; conversations keep their thread", () => {
	const base = { bot: "ops", message: "", startedAt: "2026-10-30T02:00:00.000Z", tools: [], files: [], result: "" };
	const priv = join(home, ".nakata", "bots", "work", "ops");
	saveRun({ ...base, id: "20261030-020000-aaaa", trigger: "manual", status: "ok", cwd: priv, sessionId: "11111111-1111-4111-8111-111111111111", result: "hi" }, home);
	saveRun({ ...base, id: "20261030-030000-bbbb", trigger: "schedule", routine: "brief", status: "ok", cwd: priv, sessionId: "22222222-2222-4222-8222-222222222222", result: "Brief: all green" }, home);
	// The conversation resumes its own thread, never the newer routine session.
	expect(botSession(bot(), priv, home, () => true)).toEqual({ resume: "11111111-1111-4111-8111-111111111111" });
	expect(routineContext("ops", "brief", home)).toContain("Brief: all green");
	expect(routineContext("ops", "other", home)).toBe("");
	expect(routinePrompt("Send the brief", "brief", "2026-10-30T06:00:00.000Z")).toMatch(/^Scheduled run of your routine "brief" \(due .+\)\. Do it now, in full, even if an earlier run did the same\.\n\nSend the brief$/);
});

test("a scheduled run is invoked fresh with the routine prompt", async () => {
	const command = script("args-nakata", `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(home, "args.txt")}"\necho '{"type":"result","session_id":"s","is_error":false}'\n`);
	await executeRun(bot(), "Send the brief", { trigger: "schedule", routine: "brief", plannedAt: "2026-10-30T06:00:00.000Z", home, command });
	const args = readFileSync(join(home, "args.txt"), "utf8").split("\n");
	expect(args).not.toContain("--continue");
	expect(args).not.toContain("--resume");
	expect(args[args.indexOf("-p") + 1]).toStartWith('Scheduled run of your routine "brief"');
});

test("executeRun coalesces 500 rapid tool calls into minimal persists without losing any audit data", async () => {
	const streamPath = join(home, "burst.jsonl");
	const lines: string[] = [];
	for (let i = 0; i < 500; i++) {
		lines.push(JSON.stringify({ type: "tool_call", id: `c${i}`, name: i % 2 === 0 ? "Read" : "Write", input: { file_path: `/w/f-${i % 20}.ts` } }));
		lines.push(JSON.stringify({ type: "tool_result", id: `c${i}`, content: "ok", is_error: false }));
	}
	lines.push(JSON.stringify({ type: "text", content: "burst complete" }));
	lines.push(JSON.stringify({ type: "result", session_id: "s-burst", is_error: false, usage: { input: 500, output: 100 } }));
	writeFileSync(streamPath, `${lines.join("\n")}\n`);
	const command = script("burst-nakata", `#!/bin/sh\nexec /bin/cat "${streamPath}"\n`);

	let updates = 0;
	const record = await executeRun(bot(), "burst", {
		trigger: "manual",
		home,
		command,
		onUpdate: () => {
			updates++;
		},
	});
	expect(record.status).toBe("ok");
	expect(record.tools.length).toBe(500);
	expect(record.tools.every((t) => t.ok === true)).toBe(true);
	expect(record.files.length).toBe(20);
	expect(record.result).toBe("burst complete");
	// Coalesced from 1,003 persists down to a handful (start + optional throttled + result + finish).
	expect(updates).toBeLessThanOrEqual(10);
	const saved = JSON.parse(readFileSync(join(runsDir("ops", home), `${record.id}.json`), "utf8"));
	expect(saved.tools.length).toBe(500);
	expect(readFileSync(join(runsDir("ops", home), `${record.id}.events.jsonl`), "utf8").trim().split("\n").length).toBe(1002);
});

test("executeRun still persists live intermediate updates during slower tool runs and flushes error immediately", async () => {
	const command = script(
		"slow-nakata",
		`#!/bin/sh
echo '{"type":"tool_call","id":"c1","name":"Read","input":{"file_path":"/w/a.ts"}}'
sleep 0.35
echo '{"type":"tool_result","id":"c1","content":"ok","is_error":false}'
echo '{"type":"error","content":"upstream hiccup"}'
echo '{"type":"result","session_id":"s-slow","is_error":true}'
`,
	);
	const snapshots: { status: string; tools: number; error?: string }[] = [];
	const record = await executeRun(bot(), "slow", {
		trigger: "manual",
		home,
		command,
		onUpdate: (r) => snapshots.push({ status: r.status, tools: r.tools.length, error: r.error }),
	});
	expect(record.status).toBe("error");
	expect(record.error).toBe("upstream hiccup");
	// At least one live intermediate update saw c1 while still running before finish.
	expect(snapshots.some((s) => s.status === "running" && s.tools === 1 && !s.error)).toBe(true);
	expect(snapshots.some((s) => s.error === "upstream hiccup")).toBe(true);
});

test("botSession and routineContext support shared runs list and match disk scan semantics", () => {
	const priv = join(home, ".nakata", "bots", "work", "ops");
	const base = { bot: "ops", message: "", startedAt: "2026-10-30T02:00:00.000Z", tools: [], files: [], result: "" };
	saveRun({ ...base, id: "20261030-010000-aaaa", trigger: "manual", status: "ok", cwd: priv, sessionId: "sess-old", result: "old" }, home);
	saveRun({ ...base, id: "20261030-020000-bbbb", trigger: "schedule", routine: "daily", status: "ok", cwd: priv, sessionId: "sess-sched", result: "Daily OK" }, home);
	saveRun({ ...base, id: "20261030-030000-cccc", trigger: "manual", status: "error", cwd: priv, result: "" }, home);
	expect(botSession(bot(), priv, home, () => true)).toEqual({ resume: "sess-old" });
	expect(botSession(bot(), priv, home, () => false)).toBe("fresh");
	expect(routineContext("ops", "daily", home)).toContain("Daily OK");
	const preloaded = [
		{ ...base, id: "20261030-020000-bbbb", trigger: "schedule" as const, routine: "daily", status: "ok" as const, cwd: priv, sessionId: "sess-sched", result: "From cache" },
		{ ...base, id: "20261030-010000-aaaa", trigger: "manual" as const, status: "ok" as const, cwd: priv, sessionId: "sess-cached", result: "old" },
	];
	expect(botSession(bot(), priv, home, () => true, preloaded)).toEqual({ resume: "sess-cached" });
	expect(routineContext("ops", "daily", home, preloaded)).toContain("From cache");
});
