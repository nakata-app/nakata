import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEvent, finalText, listRuns, newRunId, pruneRuns, readRunEvents, runsDir, saveRun, type RunRecord } from "./runs.ts";

const record = (overrides: Partial<RunRecord> = {}): RunRecord => ({
	id: "20261030-030000-abcd",
	bot: "ops",
	trigger: "manual",
	message: "hi",
	status: "running",
	startedAt: new Date().toISOString(),
	tools: [],
	files: [],
	result: "",
	...overrides,
});

test("stream events fold into an audit trail: calls, outcomes, files, answer, usage", () => {
	const r = record();
	const pending = new Map();
	applyEvent(r, { type: "text", content: "Let me look." }, pending);
	expect(applyEvent(r, { type: "tool_call", id: "c1", name: "Read", input: { file_path: "/w/a.md" } }, pending)).toBe(true);
	applyEvent(r, { type: "tool_result", id: "c1", content: "...", is_error: false }, pending);
	applyEvent(r, { type: "tool_call", id: "c2", name: "Write", input: { file_path: "/w/a.md", content: "x" } }, pending);
	applyEvent(r, { type: "tool_result", id: "c2", content: "ok", is_error: false }, pending);
	applyEvent(r, { type: "tool_call", id: "c3", name: "Bash", input: { command: "git push" } }, pending);
	applyEvent(r, { type: "tool_result", id: "c3", content: "Permission denied: owner said no\nmore", is_error: true }, pending);
	applyEvent(r, { type: "text", content: "Done: updated a.md. DONE" }, pending);
	applyEvent(r, { type: "result", session_id: "s1", is_error: false, usage: { input: 120, output: 30 } }, pending);
	expect(r.tools.map((t) => [t.name, t.summary, t.ok])).toEqual([
		["Read", "/w/a.md", true],
		["Write", "/w/a.md", true],
		["Bash", "git push", false],
	]);
	expect(r.tools[2]!.error).toBe("Permission denied: owner said no");
	expect(r.files).toEqual([{ path: "/w/a.md", mode: "write" }]);
	expect(finalText(r)).toBe("Done: updated a.md.");
	expect(r.usage).toEqual({ input: 120, output: 30 });
	expect(r.sessionId).toBe("s1");
	expect(pending.size).toBe(0);
});

test("history lists newest first, flags crashed runs and keeps a bounded number", () => {
	const home = mkdtempSync(join(tmpdir(), "runs-"));
	const ids = ["20261030-010000-aaaa", "20261030-020000-bbbb", "20261030-030000-cccc"];
	for (const id of ids) saveRun(record({ id, status: "ok" }), home);
	saveRun(record({ id: "20261030-040000-dddd", status: "running", pid: 999_999_9 }), home);
	writeFileSync(join(runsDir("ops", home), "20261030-010000-aaaa.events.jsonl"), "{}\n");
	const runs = listRuns("ops", home);
	expect(runs.map((r) => r.id)).toEqual(["20261030-040000-dddd", ...ids.slice().reverse()]);
	expect(runs[0]!.status).toBe("error");
	expect(runs[0]!.error).toContain("exited without finishing");
	expect(pruneRuns("ops", home, 2)).toBe(2);
	expect(readdirSync(runsDir("ops", home)).sort()).toEqual(["20261030-030000-cccc.json", "20261030-040000-dddd.json"]);
	expect(newRunId(new Date("2026-10-30T03:04:05"))).toMatch(/^20261030-030405-[a-z0-9]{4}$/);
});

test("applyEvent O(1) index matches linear semantics for 500 tool calls, upgrades, duplicates and external mutations", () => {
	const r = record({
		tools: [{ id: "pre", name: "Read", summary: "/w/pre.ts", at: "2026-10-30T00:00:00.000Z" }],
		files: [{ path: "/w/pre.ts", mode: "read" }],
	});
	const pending = new Map<string, { name: string; input: Record<string, unknown> }>();
	pending.set("pre", { name: "Write", input: { file_path: "/w/pre.ts" } });
	// Upgrades pre-existing file entry seeded before first applyEvent call.
	expect(applyEvent(r, { type: "tool_result", id: "pre", content: "ok", is_error: false }, pending)).toBe(true);
	expect(r.tools[0]!.ok).toBe(true);
	expect(r.files).toEqual([{ path: "/w/pre.ts", mode: "write" }]);

	for (let i = 0; i < 500; i++) {
		const id = `c${i}`;
		const file = `/w/f-${i % 25}.ts`;
		expect(applyEvent(r, { type: "tool_call", id, name: i % 2 === 0 ? "Read" : "Write", input: { file_path: file } }, pending)).toBe(true);
		expect(applyEvent(r, { type: "tool_result", id, content: "ok", is_error: false }, pending)).toBe(true);
	}
	// Read after write must not downgrade write -> read.
	applyEvent(r, { type: "tool_call", id: "c-read-after-write", name: "Read", input: { file_path: "/w/f-1.ts" } }, pending);
	applyEvent(r, { type: "tool_result", id: "c-read-after-write", content: "ok", is_error: false }, pending);

	// Duplicate tool ID keeps first-match semantics like Array.prototype.find.
	applyEvent(r, { type: "tool_call", id: "dup", name: "Bash", input: { command: "echo 1" } }, pending);
	applyEvent(r, { type: "tool_call", id: "dup", name: "Bash", input: { command: "echo 2" } }, pending);
	applyEvent(r, { type: "tool_result", id: "dup", content: "boom", is_error: true }, pending);
	const dups = r.tools.filter((t) => t.id === "dup");
	expect(dups.length).toBe(2);
	expect(dups[0]!.ok).toBe(false);
	expect(dups[1]!.ok).toBeUndefined();

	// External array mutation resyncs the index transparently.
	r.tools.push({ id: "ext", name: "Read", summary: "/w/ext.ts", at: "2026-10-30T00:00:00.000Z" });
	applyEvent(r, { type: "tool_result", id: "ext", content: "ok", is_error: false }, pending);
	expect(r.tools.at(-1)!.ok).toBe(true);

	expect(r.tools.length).toBe(505);
	expect(r.files.length).toBe(26);
	expect(r.files.find((f) => f.path === "/w/f-1.ts")!.mode).toBe("write");
	expect(applyEvent(r, { type: "text", content: "hello" }, pending)).toBe(false);
	expect(applyEvent(r, { type: "error", content: "err" }, pending)).toBe(true);
});

test("readRunEvents handles incremental tailing, checkpoints, torn writes, valid-without-newline, truncation, inode swap, and symlinks", () => {
	const home = mkdtempSync(join(tmpdir(), "runs-tail-"));
	try {
		const bot = "tailbot";
		const id = "20261231-100000-abcd";
		const dir = runsDir(bot, home);
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${id}.events.jsonl`);

		// Invalid run id fails closed.
		expect(readRunEvents(bot, "../escape", 0, home)).toEqual({ lines: [], next: 0 });
		// Missing file returns empty.
		expect(readRunEvents(bot, id, 0, home)).toEqual({ lines: [], next: 0 });

		// Write 600 non-empty lines across multiple 256-line checkpoints + multibyte UTF-8 + blank lines + corrupt line 25.
		const initialLines: string[] = [];
		for (let i = 0; i < 600; i++) {
			if (i === 10) initialLines.push(""); // blank line skipped by filter(Boolean)
			if (i === 25) initialLines.push("{bad-json-middle");
			else initialLines.push(JSON.stringify({ type: "text", i, msg: `hello-🚀-ü-${"a".repeat(600)}` }));
		}
		writeFileSync(file, initialLines.join("\n") + "\n");

		// Cold read from near tail (checkpoint resume test later).
		const tail1 = readRunEvents(bot, id, 595, home);
		expect(tail1.lines).toHaveLength(5);
		expect((tail1.lines[0] as { i: number }).i).toBe(595);
		expect(tail1.next).toBe(600);

		// Idle poll when caught up returns [] immediately.
		expect(readRunEvents(bot, id, 600, home)).toEqual({ lines: [], next: 600 });
		// Polling past EOF preserves `from`.
		expect(readRunEvents(bot, id, 700, home)).toEqual({ lines: [], next: 700 });

		// Backwards seek hits earlier checkpoint (< tailLineCount) and also skips corrupt line 25 from 0.
		const mid = readRunEvents(bot, id, 300, home);
		expect(mid.lines).toHaveLength(300);
		expect((mid.lines[0] as { i: number }).i).toBe(300);
		expect(mid.next).toBe(600);

		const all = readRunEvents(bot, id, 0, home);
		expect(all.lines).toHaveLength(599); // line 25 was corrupt and skipped
		expect(all.next).toBe(599);

		// Negative and non-integer `from` fall back identically to Array.slice.
		const neg = readRunEvents(bot, id, -2, home);
		expect(neg.lines).toHaveLength(2);
		expect((neg.lines[0] as { i: number }).i).toBe(598);
		expect(readRunEvents(bot, id, 598.5, home).lines).toHaveLength(2);

		// Torn trailing write (no newline, incomplete JSON): must not advance past torn line.
		appendFileSync(file, '{"type":"text","i":600');
		const torn = readRunEvents(bot, id, 600, home);
		expect(torn).toEqual({ lines: [], next: 600 });

		// Complete the torn line with valid JSON + newline.
		appendFileSync(file, ',"msg":"recovered"}\n');
		const recovered = readRunEvents(bot, id, 600, home);
		expect(recovered.lines).toEqual([{ type: "text", i: 600, msg: "recovered" }]);
		expect(recovered.next).toBe(601);

		// Valid JSON without trailing newline, then later appended newline + new event.
		appendFileSync(file, '{"type":"text","i":601}');
		const noNl = readRunEvents(bot, id, 601, home);
		expect(noNl.lines).toEqual([{ type: "text", i: 601 }]);
		expect(noNl.next).toBe(602);
		appendFileSync(file, '\n{"type":"text","i":602}\n');
		const afterNoNl = readRunEvents(bot, id, 602, home);
		expect(afterNoNl.lines).toEqual([{ type: "text", i: 602 }]);
		expect(afterNoNl.next).toBe(603);

		// Truncation resets cache cleanly.
		truncateSync(file, 0);
		writeFileSync(file, '{"type":"text","i":0}\n{"type":"text","i":1}\n');
		const afterTrunc = readRunEvents(bot, id, 0, home);
		expect(afterTrunc.lines).toEqual([{ type: "text", i: 0 }, { type: "text", i: 1 }]);
		expect(afterTrunc.next).toBe(2);

		// In-place same-length overwrite (same inode, same size, different content/mtime) invalidates cache.
		writeFileSync(file, '{"type":"text","i":9}\n{"type":"text","i":8}\n');
		const afterSameSizeOverwrite = readRunEvents(bot, id, 0, home);
		expect(afterSameSizeOverwrite.lines).toEqual([{ type: "text", i: 9 }, { type: "text", i: 8 }]);

		// Inode swap via atomic rename replaces cached inode cleanly.
		const replacement = join(dir, `${id}.events.jsonl.tmp`);
		writeFileSync(replacement, '{"type":"text","i":77}\n');
		renameSync(replacement, file);
		const afterSwap = readRunEvents(bot, id, 0, home);
		expect(afterSwap.lines).toEqual([{ type: "text", i: 77 }]);
		expect(afterSwap.next).toBe(1);

		// Symlink rejection via O_NOFOLLOW.
		const target = join(dir, "secret.jsonl");
		writeFileSync(target, '{"secret":true}\n');
		rmSync(file);
		symlinkSync(target, file);
		expect(readRunEvents(bot, id, 0, home)).toEqual({ lines: [], next: 0 });

		// Non-regular file (directory) fails closed without reading or caching.
		rmSync(file);
		mkdirSync(file);
		expect(readRunEvents(bot, id, 0, home)).toEqual({ lines: [], next: 0 });
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("readRunEvents LRU cache bounds memory across >64 run files", () => {
	const home = mkdtempSync(join(tmpdir(), "runs-lru-"));
	try {
		const bot = "lrubot";
		const dir = runsDir(bot, home);
		mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 80; i++) {
			const id = `20261231-${String(100000 + i).slice(0, 6)}-abcd`;
			writeFileSync(join(dir, `${id}.events.jsonl`), JSON.stringify({ i }) + "\n");
			expect(readRunEvents(bot, id, 0, home).lines).toEqual([{ i }]);
		}
		// Re-reading an evicted early entry still works identically.
		expect(readRunEvents(bot, "20261231-100000-abcd", 0, home).lines).toEqual([{ i: 0 }]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
