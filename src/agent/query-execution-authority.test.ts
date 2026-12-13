import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery } from "./query.ts";
import { createSession } from "../session/store.ts";
import { ActStore } from "../act/store.ts";
import { recoverExecution, shouldContinue } from "../act/recovery.ts";
import type { LLMProvider } from "../provider/provider.ts";

// Production-path proof: drive the REAL runQuery orchestration (session + Act
// mirror + observer-backed gate + engine) and assert the DURABLE Act reflects
// the live engine's lifecycle disposition — i.e. advanceExecution really is the
// authority on the live path, not a separate mirror afterthought.

function scripted(turns: Array<Array<Record<string, unknown>>>): { p: LLMProvider; calls: () => number } {
	let i = 0, calls = 0;
	return {
		calls: () => calls,
		p: {
			type: "openai", model: "fixture",
			async *complete() {
				calls++;
				const events = turns[Math.min(i++, turns.length - 1)] ?? [];
				for (const e of events) yield e as never;
				if (!events.some(e => e.type === "done" || e.type === "error"))
					yield { type: "done", stopReason: events.some(e => e.type === "tool_call") ? "tool_calls" : "stop" } as never;
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["fixture"]; },
		} as LLMProvider,
	};
}

function gitFixture(): { cwd: string; home: string } {
	const cwd = mkdtempSync(join(tmpdir(), "q-auth-"));
	const home = mkdtempSync(join(tmpdir(), "q-auth-home-"));
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["config", "user.email", "t@t"], { cwd });
	execFileSync("git", ["config", "user.name", "t"], { cwd });
	writeFileSync(join(cwd, "fixture.txt"), "BROKEN\n");
	execFileSync("git", ["add", "-A"], { cwd });
	execFileSync("git", ["commit", "-qm", "i"], { cwd });
	return { cwd, home };
}

async function run(cwd: string, home: string, p: LLMProvider, exec: (c: { name: string }) => Promise<{ content: string }>) {
	const session = createSession(cwd, home);
	const events: Array<Record<string, unknown>> = [];
	let steered = 0;
	for await (const ev of runQuery({
		provider: p, model: "fixture", systemPrompt: "agent", maxTokens: 100, tools: [],
		executeTool: exec as never,
		messages: [{ type: "user", content: "Inspect the fixture bug, fix it, and verify the fix." }],
		session: { handle: session, cwd },
		evolution: { enabled: true, cwd, home },
	})) { events.push(ev as unknown as Record<string, unknown>); if ((ev as { type: string }).type === "steered") steered++; }
	return { session, events, steered };
}

describe("runQuery routes the live path through the durable Act (V1.1)", () => {
	test("ACCEPTANCE: model completes VERIFIED on first done (gate removed, natural stop trusted)", async () => {
		const { cwd, home } = gitFixture();
		try {
			const { p, calls } = scripted([
				[{ type: "text", content: "Let me inspect." }, { type: "tool_call", toolCall: { id: "r", name: "Read", input: { path: "fixture.txt" } } }],
				[{ type: "text", content: "I found the problem. I'll continue by updating the affected modules." }],
				[{ type: "tool_call", toolCall: { id: "e", name: "Edit", input: { path: "fixture.txt" } } }],
				[{ type: "text", content: "The patch is applied. Next I'll run verification." }],
				[{ type: "text", content: "Running verification." }, { type: "tool_call", toolCall: { id: "b", name: "Bash", input: { command: "#check[id=v scope=PROJECT] grep -q FIXED fixture.txt" } } }],
				[{ type: "text", content: "Verification passed. Fixed." }],
			]);
			const exec = async (c: { name: string }) => c.name === "Edit" ? (writeFileSync(join(cwd, "fixture.txt"), "FIXED\n"), { content: "edited" }) : c.name === "Read" ? { content: readFileSync(join(cwd, "fixture.txt"), "utf8") } : { content: "ok" };
			const { session, events, steered } = await run(cwd, home, p, exec);

			const dones = events.filter((e) => e.type === "done") as Array<{ outcome?: string }>;
			// Gate removed: no completion gate means the model's natural stop IS the
			// completion decision (trusted, with real tool-execution evidence). The
			// gate-independent continuation guard still nudges the model past its
			// "I'll continue…" / "Next I'll…" progress turns (turns 2 and 4) so it
			// actually runs the Edit + Bash verification before finalizing.
			expect(calls()).toBe(6);
			expect(dones.length).toBe(1);
			expect(dones[0]?.outcome).toBe("VERIFIED");
			// Continuation nudges are model-facing steering only; they must not leak
			// into the user-visible event stream. Six provider calls prove both
			// progress turns were continued through to the next tool call.
			expect(steered).toBe(0);

			// THE DURABLE ACT reflects the live disposition: terminal VERIFIED with
			// the observer's real workspace mutation evidence.
			const act = new ActStore(cwd, home).latestForSession(session.id);
			expect(act).not.toBeNull();
			expect(act!.status).toBe("verified");
			expect(act!.outcome).toBe("VERIFIED");
			expect(act!.evidence.join(" ")).toContain("mutations: 1");
			// Recovery sees the same committed truth; a completed Execution does not rerun.
			expect(shouldContinue(recoverExecution(new ActStore(cwd, home), act!.id))).toBe(false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("simple conversational query completes in one Attempt (no forced retry cycle)", async () => {
		const { cwd, home } = gitFixture();
		try {
			const { p, calls } = scripted([[{ type: "text", content: "4." }]]);
			const { session, events } = await run(cwd, home, p, async () => ({ content: "" }));
			expect(calls()).toBe(1);
			expect(events.filter((e) => e.type === "done").length).toBe(1);
			const act = new ActStore(cwd, home).latestForSession(session.id);
			// Gate removed: pure conversational stop, trusted as VERIFIED with the
			// honest conversational classification (nothing to verify).
			expect(act?.status).toBe("verified");
			expect(act?.outcome).toBe("VERIFIED");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("CRASH/RESUME: terminal Act after continuation loop is recovered with same identity", async () => {
		const { cwd, home } = gitFixture();
		try {
			// The continuation guard is budget capped: the same announcement
			// restated 3 times fires the loop error within budget, which ends
			// the run as a visible FAILED error, never a silent VERIFIED.
			// The scripted provider repeats the same sentence so the detector
			// fires inside the steering budget.
			const { p } = scripted([
				[{ type: "text", content: "I'll continue by inspecting the modules." }],
				[{ type: "text", content: "I'll continue by inspecting the modules." }],
				[{ type: "text", content: "I'll continue by inspecting the modules." }],
				[{ type: "text", content: "I'll continue by inspecting the modules." }],
			]);
			const { session, events } = await run(cwd, home, p, async () => ({ content: "" }));
			// The loop is surfaced as a visible error, not a silent completion.
			expect(events.some((e) => e.type === "error")).toBe(true);
			const act = new ActStore(cwd, home).latestForSession(session.id);
			expect(act).not.toBeNull();
			expect(act!.status).toBe("failed");
			expect(act!.outcome).toBe("FAILED");
			// The same durable identity is recoverable.
			const pkt = recoverExecution(new ActStore(cwd, home), act!.id);
			expect(pkt?.executionId).toBe(act!.id);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});
});
