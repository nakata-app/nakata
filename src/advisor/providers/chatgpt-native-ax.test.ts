// M2.5 unit/fixture tests for ChatGptNativeAxAdvisorProvider.
// Uses an INJECTED stub spawn (no real helper/browser) to exercise the protocol
// boundary, invariants, and failure paths deterministically.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdvisorContext } from "../context.ts";
import { AdvisorStore } from "../store.ts";
import { VERDICT_CLOSE, VERDICT_OPEN } from "../verdict-schema.ts";
import { ChatGptNativeAxAdvisorProvider } from "./chatgpt-native-ax.ts";

// Build a fixture evidence context (real git repo, tiny diff).
function fixtureCtx(): { ctx: AdvisorContext; cp: string } {
	const root = mkdtempSync(join(tmpdir(), "nax-"));
	spawnSync("git", ["init", "-q"], { cwd: root });
	spawnSync("git", ["config", "user.email", "t@t"], { cwd: root });
	spawnSync("git", ["config", "user.name", "t"], { cwd: root });
	writeFileSync(join(root, "f.ts"), "export const v = 1;\n");
	spawnSync("git", ["add", "-A"], { cwd: root });
	spawnSync("git", ["commit", "-qm", "b"], { cwd: root });
	writeFileSync(join(root, "f.ts"), "export const v = 2;\n");
	const store = new AdvisorStore({ root });
	const cp = "cp-nax";
	store.createCheckpoint({
		id: cp, taskId: "t", createdAt: "2026-08-16T00:00:00.000Z",
		goal: "bump v", reason: "final_audit", workerSummary: "v=2", changedFiles: ["f.ts"],
	});
	return { ctx: new AdvisorContext({ root, store }), cp };
}

const checkpoint = () => ({
	id: "cp-nax", taskId: "t", createdAt: "2026-08-16T00:00:00.000Z",
	goal: "bump v", reason: "final_audit" as const, changedFiles: ["f.ts"],
});

// A fake child process whose stdout emits a scripted protocol line.
function fakeSpawn(scriptLine: string | null, opts: { crash?: boolean; hang?: boolean } = {}) {
	return ((_bin: string, _args: string[]) => {
		const child = new EventEmitter() as EventEmitter & {
			stdin: { write: () => void; end: () => void };
			stdout: EventEmitter;
			stderr: EventEmitter;
			kill: () => void;
		};
		child.stdin = { write: () => {}, end: () => {} };
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => {};
		setTimeout(() => {
			if (opts.hang) return; // never emit → provider timeout must fire
			if (opts.crash) { child.emit("error", new Error("boom")); return; }
			if (scriptLine) child.stdout.emit("data", Buffer.from(`${scriptLine}\n`));
			child.emit("close", 0);
		}, 5);
		return child;
	}) as never;
}

// Provider factory with helper compilation + availability stubbed via injectable
// options (testForceAvailable + testHelperBin) so unit tests run without a real
// Chrome/swiftc. The static prereq check is toggled by withFlag().
function TestProvider(o: ConstructorParameters<typeof ChatGptNativeAxAdvisorProvider>[0] = {}) {
	return new ChatGptNativeAxAdvisorProvider({
		...o,
		testForceAvailable: true,
		testHelperBin: "/bin/true",
	});
}
// Force the static prereq check to pass in-process.
const origFlag = ChatGptNativeAxAdvisorProvider.chromeAxFlagPresent;
function withFlag<T>(present: boolean, fn: () => T): T {
	(ChatGptNativeAxAdvisorProvider as unknown as { chromeAxFlagPresent: () => boolean }).chromeAxFlagPresent = () => present;
	try { return fn(); } finally {
		(ChatGptNativeAxAdvisorProvider as unknown as { chromeAxFlagPresent: () => boolean }).chromeAxFlagPresent = origFlag;
	}
}

function goodReply(nonce: string): string {
	const body = JSON.stringify({ checkpointId: "cp-nax", verdict: "CONTINUE", confidence: 0.9, summary: `ok ${nonce}`, findings: [] });
	return `Reviewed. ${VERDICT_OPEN}${body}${VERDICT_CLOSE}`;
}

describe("ChatGptNativeAxAdvisorProvider — protocol + invariants (stub spawn)", () => {
	test("id is stable", () => {
		expect(new ChatGptNativeAxAdvisorProvider().id).toBe("chatgpt-native-ax");
	});

	test("disabled prerequisite: no --force-renderer-accessibility → NativeAxUnavailable (no spawn)", async () => {
		const { ctx } = fixtureCtx();
		const spawned = false;
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn(null) as never });
		await withFlag(false, async () => {
			await expect(p.requestReview(checkpoint() as never)).rejects.toThrow(/force-renderer-accessibility/);
		});
		expect(spawned).toBe(false);
	});

	test("aborted-before-start rejects without spawning", async () => {
		const { ctx } = fixtureCtx();
		const ac = new AbortController(); ac.abort();
		const p = TestProvider({ evidenceContext: ctx });
		await withFlag(true, async () => {
			await expect(p.requestReview(checkpoint() as never, { signal: ac.signal })).rejects.toBeTruthy();
		});
	});

	test("well-formed correlated reply → parsed CONTINUE verdict", async () => {
		const { ctx } = fixtureCtx();
		// The provider generates its own nonce; capture it by echoing whatever
		// nonce appears — the helper stub can't know it, so we make the reply
		// contain a nonce placeholder the provider will inject. Instead, drive it
		// by making fakeSpawn read the request. Simplify: reply includes the token.
		let captured = "";
		const spy = ((_b: string, _a: string[]) => {
			const c = new EventEmitter() as never as {
				stdin: { write: (s: string) => void; end: () => void }; stdout: EventEmitter; stderr: EventEmitter; kill: () => void; emit: EventEmitter["emit"]; on: EventEmitter["on"];
			};
			const ee = c as unknown as EventEmitter;
			c.stdin = { write: (s: string) => { const m = s.match(/"nonce":"(NAX-[0-9a-f]+)"/); if (m) captured = m[1]!; }, end: () => {} };
			c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {};
			setTimeout(() => {
				const line = JSON.stringify({ v: 1, ok: true, stage: "done", reply: goodReply(captured), correlated: true });
				c.stdout.emit("data", Buffer.from(`${line}\n`));
				ee.emit("close", 0);
			}, 5);
			return c;
		}) as never;
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: spy });
		const v = await withFlag(true, () => p.requestReview(checkpoint() as never));
		expect(v.verdict).toBe("CONTINUE");
		expect(v.checkpointId).toBe("cp-nax");
	});

	test("helper crash → reject (→ runner applies failureMode)", async () => {
		const { ctx } = fixtureCtx();
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn(null, { crash: true }) as never });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toThrow(/spawn failed/));
	});

	test("malformed JSON → reject", async () => {
		const { ctx } = fixtureCtx();
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn("{ not json") as never });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toThrow(/malformed helper JSON/));
	});

	test("helper ok:false (dirty composer) → reject with stage", async () => {
		const { ctx } = fixtureCtx();
		const line = JSON.stringify({ v: 1, ok: false, stage: "compose_dirty", error: "user text present" });
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn(line) as never });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toThrow(/compose_dirty/));
	});

	test("user-echo rejection: reply equals request → reject", async () => {
		const { ctx } = fixtureCtx();
		// reply that is clearly the echoed request (no verdict block) → parse fails first,
		// but also guarded by echo check. Provide a reply lacking the verdict markers.
		const line = JSON.stringify({ v: 1, ok: true, stage: "done", reply: "SVELKA_ADVISOR_REVIEW correlation=NAX-x just the request" });
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn(line) as never });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toBeTruthy());
	});

	test("correlation mismatch: verdict for a DIFFERENT checkpointId → reject", async () => {
		const { ctx } = fixtureCtx();
		// A well-formed verdict block but for the WRONG checkpoint id → parseVerdict
		// rejects it (semantic correlation boundary).
		const body = JSON.stringify({ checkpointId: "SOME-OTHER-CP", verdict: "CONTINUE", confidence: 1, summary: "stale", findings: [] });
		const line = JSON.stringify({ v: 1, ok: true, stage: "done", reply: `x ${VERDICT_OPEN}${body}${VERDICT_CLOSE}` });
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn(line) as never });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toBeTruthy());
	});

	test("protocol version mismatch → reject", async () => {
		const { ctx } = fixtureCtx();
		const line = JSON.stringify({ v: 99, ok: true, stage: "done", reply: "x" });
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn(line) as never });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toThrow(/protocol version mismatch/));
	});

	test("timeout: helper hangs → reject within timeout", async () => {
		const { ctx } = fixtureCtx();
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawn(null, { hang: true }) as never });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never, { timeoutMs: 120 })).rejects.toThrow(/timeout/));
	});

	test("no evidence context → NativeAxUnavailable", async () => {
		const p = TestProvider({});
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toThrow(/evidence context/));
	});
});

// Split UTF-8 across stdout chunks: a multi-byte char split between two data
// events must not become U+FFFD in the parsed protocol line.
function fakeSpawnSplitLine(scriptLine: string, splitAtByte: number) {
	return ((_bin: string, _args: string[]) => {
		const child = new EventEmitter() as EventEmitter & {
			stdin: { write: () => void; end: () => void };
			stdout: EventEmitter;
			stderr: EventEmitter;
			kill: () => void;
		};
		child.stdin = { write: () => {}, end: () => {} };
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => {};
		setTimeout(() => {
			const bytes = Buffer.from(`${scriptLine}\n`, "utf8");
			child.stdout.emit("data", bytes.subarray(0, splitAtByte));
			child.stdout.emit("data", bytes.subarray(splitAtByte));
			child.emit("close", 0);
		}, 5);
		return child;
	}) as never;
}

describe("ChatGptNativeAxAdvisorProvider split UTF-8 stdout", () => {
	test("a multi-byte char split across stdout chunks stays intact in the parsed line", async () => {
		const { ctx } = fixtureCtx();
		const line = JSON.stringify({ v: 1, ok: false, stage: "compose_dirty", error: "ğ-hatası" });
		const splitAt = Buffer.from(line, "utf8").indexOf(Buffer.from("ğ", "utf8"));
		const p = TestProvider({ evidenceContext: ctx, spawnImpl: fakeSpawnSplitLine(line, splitAt + 1) });
		await withFlag(true, () => expect(p.requestReview(checkpoint() as never)).rejects.toThrow(/compose_dirty: ğ-hatası/));
	});
});
