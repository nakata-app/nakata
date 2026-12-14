import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEvent, finalText, listRuns, newRunId, pruneRuns, runsDir, saveRun, type RunRecord } from "./runs.ts";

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
