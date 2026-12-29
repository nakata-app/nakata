import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	buildTurnMemoryPayload,
	parseIngestReceipt,
	turnMemoryCanonicalKey,
	writeTurnMemory,
} from "./mnemonics-writeback.ts";
import { formatTurnMemory, retrieveTurnMemory, type FetchLike } from "./mnemonics-turn.ts";

const PREV_URL = process.env.SVELKA_MNEMONICS_URL;
const PREV_WRITEBACK = process.env.SVELKA_MEMORY_WRITEBACK;
const PREV_PER_TURN = process.env.SVELKA_MEMORY_PER_TURN;

beforeEach(() => {
	process.env.SVELKA_MNEMONICS_URL = "http://127.0.0.1:7810";
	process.env.SVELKA_MEMORY_PER_TURN = "1";
	delete process.env.SVELKA_MEMORY_WRITEBACK;
});

afterEach(() => {
	if (PREV_URL === undefined) delete process.env.SVELKA_MNEMONICS_URL;
	else process.env.SVELKA_MNEMONICS_URL = PREV_URL;
	if (PREV_WRITEBACK === undefined) delete process.env.SVELKA_MEMORY_WRITEBACK;
	else process.env.SVELKA_MEMORY_WRITEBACK = PREV_WRITEBACK;
	if (PREV_PER_TURN === undefined) delete process.env.SVELKA_MEMORY_PER_TURN;
	else process.env.SVELKA_MEMORY_PER_TURN = PREV_PER_TURN;
});

describe("turn memory payload", () => {
	it("retrieves the learned outcome even when a legacy episode summary only repeats the request", async () => {
		const payload = buildTurnMemoryPayload({
			userText: "Investigate " + "context ".repeat(150),
			assistantText: "The timeout cleanup was missing; cleanup now runs in finally.",
			cwd: "/repo", sessionId: "roundtrip", outcome: "VERIFIED",
		})!;
		const result = await retrieveTurnMemory({
			query: "timeout cleanup", cwd: "/repo",
			fetchImpl: async () => new Response(JSON.stringify({ results: [{
				text: payload.texts[0], summary: "Investigate the old timeout",
			}] })),
		});
		expect(result?.promptSection).toContain("cleanup now runs in finally");
		expect(formatTurnMemory([{ text: payload.texts[0], summary: payload.summary }]))
			.toContain("cleanup now runs in finally");
		expect(payload.summary).toContain("cleanup now runs in finally");
	});
	it("uses a stable canonical key for the same session request", () => {
		const a = turnMemoryCanonicalKey("session-1", "fix provider timeout");
		const b = turnMemoryCanonicalKey("session-1", "fix provider timeout");
		const c = turnMemoryCanonicalKey("session-1", "fix another timeout");
		expect(a).toBe(b);
		expect(a).not.toBe(c);
	});

	it("keeps ambient outcomes out of the verified canonical slot", () => {
		const verified = turnMemoryCanonicalKey(
			"session-1",
			"fix provider timeout",
			true,
		);
		const ambient = turnMemoryCanonicalKey(
			"session-1",
			"fix provider timeout",
			false,
		);
		expect(verified).toStartWith("svelka:episode:session-1:");
		expect(ambient).toStartWith("svelka:episode:ambient:session-1:");
		expect(ambient).not.toBe(verified);
	});

	it("scopes episodes to the project and bounds content", () => {
		const payload = buildTurnMemoryPayload({
			userText: "x".repeat(10_000),
			assistantText: "y".repeat(10_000),
			cwd: "/Users/test/project",
			sessionId: "abc",
			outcome: "VERIFIED",
		});
		expect(payload).not.toBeNull();
		expect(payload?.meta.project).toBe("/Users/test/project");
		expect(payload?.meta.kind).toBe("episode");
		expect(payload?.meta.verified).toBe(true);
		expect(payload?.meta.evidence_count).toBe(1);
		expect(payload?.meta.evidence_type).toBe("verified_turn");
		expect(payload?.meta.confidence).toBe(1);
		expect(payload?.tier).toBe(1);
		expect(payload?.canonical_key).toStartWith("svelka:episode:abc:");
		expect(payload?.retire_canonical_keys).toEqual([
			turnMemoryCanonicalKey("abc", "x".repeat(1_200), false),
		]);
		expect(payload?.texts[0].length).toBeLessThan(4_000);
	});

	it("stores unverified outcomes as ambient memory", () => {
		const payload = buildTurnMemoryPayload({
			userText: "continue investigation",
			assistantText: "partial progress only",
			cwd: "/Users/test/project",
			sessionId: "abc",
			outcome: "INCONCLUSIVE",
		});
		expect(payload?.meta.verified).toBe(false);
		expect(payload?.meta.evidence_count).toBe(1);
		expect(payload?.meta.evidence_type).toBe("ambient_turn");
		expect(payload?.meta.confidence).toBe(0.55);
		expect(payload?.tier).toBe(2);
		expect(payload?.canonical_key).toStartWith(
			"svelka:episode:ambient:abc:",
		);
		expect("retire_canonical_keys" in (payload ?? {})).toBe(false);
	});

	it("sanitizes ephemeral path leakage (q_leak) and records spr_score metadata", () => {
		const payload = buildTurnMemoryPayload({
			userText: "verify build in worktree",
			assistantText:
				"Verified runbook: edited /tmp/probe.ts and /private/var/folders/ab/cd/T/x.json in .svelka/worktrees/w1/src/index.ts",
			cwd: "/Users/test/project",
			sessionId: "rsi-1",
			outcome: "VERIFIED",
			sprScore: 1.3333,
		});
		expect(payload?.texts[0]).not.toContain("/tmp/probe.ts");
		expect(payload?.texts[0]).not.toContain("/private/var/folders/");
		expect(payload?.texts[0]).not.toContain(".svelka/worktrees/");
		expect(payload?.texts[0]).toContain("<ephemeral>");
		expect(payload?.texts[0]).toContain("<worktree>");
		expect(payload?.meta.strict_success).toBe(true);
		expect(payload?.meta.spr_score).toBe(1.3333);
	});
});


describe("writeTurnMemory", () => {
	it("posts one canonical episode to Mnemonics", async () => {
		let seenUrl = "";
		let seenBody: any;
		const fetchImpl: FetchLike = async (input, init) => {
			seenUrl = String(input);
			seenBody = JSON.parse(String(init?.body));
			return new Response(
				JSON.stringify({ canonical: { action: "add", id: 42 } }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const result = await writeTurnMemory({
			userText: "fix provider timeout",
			assistantText: "restored timeout cleanup and tests passed",
			cwd: "/repo",
			sessionId: "session-1",
			outcome: "VERIFIED",
			fetchImpl,
		});

		expect(seenUrl).toBe("http://127.0.0.1:7810/ingest");
		expect(seenBody.canonical_key).toStartWith("svelka:episode:session-1:");
		expect(seenBody.retire_canonical_keys).toEqual([
			turnMemoryCanonicalKey(
				"session-1",
				"fix provider timeout",
				false,
			),
		]);
		expect(seenBody.meta.kind).toBe("episode");
		expect(seenBody.meta.project).toBe("/repo");
		expect(result).toEqual({ stored: true, id: 42, action: "add" });
	});

	it("fails open on an unavailable memory daemon", async () => {
		const result = await writeTurnMemory({
			userText: "do work",
			assistantText: "done",
			cwd: "/repo",
			sessionId: "s",
			fetchImpl: async () => {
				throw new Error("down");
			},
		});
		expect(result).toEqual({ stored: false });
	});

	it("skips writeback when disabled", async () => {
		process.env.SVELKA_MEMORY_WRITEBACK = "0";
		let called = false;
		const result = await writeTurnMemory({
			userText: "do work",
			assistantText: "done",
			cwd: "/repo",
			sessionId: "s",
			fetchImpl: async () => {
				called = true;
				return new Response("{}", { status: 200 });
			},
		});
		expect(result).toBeNull();
		expect(called).toBe(false);
	});

	it("rejects empty or unacknowledged HTTP 200 ingest receipts while accepting ids and deduplication", async () => {
		expect(parseIngestReceipt({ ok: false })).toEqual({ stored: false, ids: [] });
		expect(parseIngestReceipt({ ok: true, ids: [], stored: 0 })).toEqual({
			stored: false,
			ids: [],
		});
		expect(parseIngestReceipt({})).toEqual({ stored: false, ids: [] });
		expect(parseIngestReceipt({ ok: true, ids: [42], stored: 1, superseded: 2 })).toEqual({
			stored: true,
			id: 42,
			ids: [42],
			superseded: 2,
		});
		expect(
			parseIngestReceipt({ ok: true, ids: [], stored: 0, skipped_duplicates: 1 }),
		).toEqual({
			stored: true,
			ids: [],
			action: "deduplicated",
		});

		for (const badBody of [{ ok: false }, { ok: true, ids: [], stored: 0 }, {}]) {
			const res = await writeTurnMemory({
				userText: "fix provider timeout",
				assistantText: "restored timeout cleanup and tests passed",
				cwd: "/repo",
				sessionId: "session-empty-check",
				outcome: "VERIFIED",
				fetchImpl: async () =>
					new Response(JSON.stringify(badBody), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			});
			expect(res).toEqual({ stored: false });
		}

		const idOnly = await writeTurnMemory({
			userText: "fix provider timeout",
			assistantText: "restored timeout cleanup and tests passed",
			cwd: "/repo",
			sessionId: "session-id-only",
			outcome: "VERIFIED",
			fetchImpl: async () =>
				new Response(JSON.stringify({ ok: true, ids: [77], stored: 1, superseded: 1 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		});
		expect(idOnly).toEqual({ stored: true, id: 77, superseded: 1 });
	});

	it("blocks goal-check, system-reminder, and trivial ack pollution from writeback", () => {
		for (const noisy of [
			"[goal check] The stop condition is NOT met yet: Parite açığı hâlâ açık",
			"<system-reminder>Background process bg_0009 exited cleanly</system-reminder>",
			"?",
			"başla",
			"evet",
		]) {
			const payload = buildTurnMemoryPayload({
				userText: noisy,
				assistantText: "Still waiting on background verifier.",
				cwd: "/Users/test/project",
				sessionId: "noise-1",
				outcome: "INCONCLUSIVE",
			});
			expect(payload).toBeNull();
		}
		// Even VERIFIED must never persist internal [goal check] or <system-reminder> wrappers
		expect(
			buildTurnMemoryPayload({
				userText: "[goal check] The stop condition is NOT met yet",
				assistantText: "Checked state.",
				cwd: "/Users/test/project",
				sessionId: "noise-2",
				outcome: "VERIFIED",
			}),
		).toBeNull();
	});
});
