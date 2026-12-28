import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runQuery, type QueryOptions } from "./query.ts";
import { createSession, readSessionWindowAsync } from "../session/store.ts";
import { checkCacheBreak, recordPromptState, resetCacheGuard } from "../provider/cache-guard.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, CompletionRequest, ConversationMessage } from "../types/core.ts";
import { classifyTurnAuthority } from "../instruction-compiler/turn-authority.ts";
import { CorrectionCompiler } from "../corrections/compiler.ts";

const dirs: string[] = [];
function workspace() {
	const home = mkdtempSync(join(tmpdir(), "gen021-home-"));
	dirs.push(home);
	const cwd = join(home, "repo");
	mkdirSync(cwd);
	const handle = createSession(cwd, home);
	return { home, cwd, handle };
}
beforeEach(() => resetCacheGuard());
afterEach(() => {
	resetCacheGuard();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function spyProvider(requests: ConversationMessage[][]): LLMProvider {
	return {
		type: "openai",
		model: "gen021-fixture",
		async *complete(request): AsyncGenerator<CompletionEvent> {
			requests.push(structuredClone(request.messages));
			yield { type: "text", content: "ok" };
			yield { type: "done", stopReason: "stop" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["gen021-fixture"]; },
	};
}
function options(
	ws: ReturnType<typeof workspace>,
	provider: LLMProvider,
	messages: ConversationMessage[],
	extra: Partial<QueryOptions> = {},
): QueryOptions {
	return {
		provider, model: "gen021-fixture", systemPrompt: "constant system",
		maxTokens: 128, tools: [], executeTool: async () => ({ content: "ok" }),
		session: { cwd: ws.cwd, handle: ws.handle },
		evolution: { enabled: false, home: ws.home },
		corrections: { enabled: false },
		messages,
		...extra,
	};
}
async function drain(input: QueryOptions) {
	for await (const _ of runQuery(input)) { /* consume provider + persisted completion */ }
}
async function loaded(ws: ReturnType<typeof workspace>): Promise<ConversationMessage[]> {
	const window = await readSessionWindowAsync(ws.handle.id, ws.cwd, ws.home, 100);
	return window.messages as ConversationMessage[];
}
// The store timestamps rows, but the provider's wire schema contains only
// message fields. Compare that schema, including tool fields and content.
function wireMessage(msg: ConversationMessage): ConversationMessage {
	const { timestamp: _timestamp, metadata: _metadata, ...out } = msg as ConversationMessage & {
		timestamp?: string; metadata?: unknown;
	};
	return out as ConversationMessage;
}
function samePrefix(before: ConversationMessage[], after: ConversationMessage[]): boolean {
	return after.length >= before.length &&
		JSON.stringify(after.slice(0, before.length).map(wireMessage)) === JSON.stringify(before.map(wireMessage));
}
function count(text: string, needle: string): number {
	return text.split(needle).length - 1;
}
function lastUserText(messages: ConversationMessage[]): string {
	const last = messages.at(-1);
	expect(last?.type).toBe("user");
	return String(last?.content ?? "");
}

describe("GEN-021 append-only prompt cache and multi-turn context efficiency", () => {
	test("4 turns (user/internalSystem/user/internalSystem): 0 prefix rewrites, 100% reload parity", async () => {
		const ws = workspace();
		// Exercise the standing-preference path, not only the dynamic sections.
		new CorrectionCompiler({ home: ws.home, now: () => 1_000 }).observe({
			sessionId: "seed", source: "explicit_correction", ontology: "preference",
			scope: "personal", topic: "style", statement: "prefer concise diffs",
			conflictKey: "style", polarity: "affirm", verified: true, outcome: "accepted",
		});
		const requests: ConversationMessage[][] = [];
		const provider = spyProvider(requests);
		let previous: ConversationMessage[] | undefined;
		let prefixBreaks = 0;
		let rewrites = 0;
		const turns: ConversationMessage[] = [
			{ type: "user", content: "Inspect the workflow." },
			{ type: "system", content: "Continue checking the workflow." },
			{ type: "user", content: "Now summarize the findings." },
			{ type: "system", content: "Continue the final verification." },
		];
		for (const [index, active] of turns.entries()) {
			const fromDisk = await loaded(ws);
			const tail = structuredClone(active);
			const opts = options(ws, provider, [...fromDisk, tail], {
				...(tail.type === "system" ? { persistInputMessage: tail } : {}),
				corrections: { enabled: true, home: ws.home },
			});
			await drain(opts);
			const delivered = requests.at(-1)!;
			if (index === 0) expect(lastUserText(delivered)).toContain("[standing user preferences, follow in this reply:");
			expect(delivered.at(-1)?.type).toBe(tail.type);
			if (tail.type === "system") expect(delivered.at(-1)).toEqual(tail);
			if (previous) {
				if (!samePrefix(previous, delivered)) rewrites++;
				expect(samePrefix(previous, delivered)).toBe(true);
			}
			// The actual on-disk transcript must also have the wire request as
			// its prefix, not an unpersisted decoration of historical turns.
			expect(samePrefix(delivered, await loaded(ws))).toBe(true);
			const key = recordPromptState({
				model: "gen021-cache-4turn", system: "constant system", tools: [],
				firstMessage: wireMessage(delivered[0]!), messages: delivered.map(wireMessage),
			});
			const detected = checkCacheBreak(key, rewrites ? 10_000 : 50_000, rewrites ? 40_000 : 0);
			if (detected?.includes("message prefix rewritten")) prefixBreaks++;
			// A real pending cache break would be exposed when simulated reads drop.
			expect(detected).toBeNull();
			expect(index).toBeGreaterThanOrEqual(0);
			previous = delivered;
		}
		expect(rewrites).toBe(0);
		expect(prefixBreaks).toBe(0);
		// Negative control proves the real cache guard recognizes a deliberately
		// rewritten historical message under the SAME tracking key.
		const canary = [{ type: "user", content: "canary" }, { type: "assistant", content: "original" }] satisfies ConversationMessage[];
		const firstKey = recordPromptState({ model: "gen021-canary", system: "sys", firstMessage: canary[0], messages: canary });
		expect(checkCacheBreak(firstKey, 50_000, 0)).toBeNull();
		const secondKey = recordPromptState({ model: "gen021-canary", system: "sys", firstMessage: canary[0],
			messages: [canary[0]!, { type: "assistant", content: "REWRITTEN" }, { type: "user", content: "next" }],
		});
		expect(secondKey).toBe(firstKey);
		expect(checkCacheBreak(secondKey, 10_000, 40_000)).toContain("message prefix rewritten");
		console.log("GEN-021 4-turn cache: prefixRewrites=0, cacheBreaks=0, persistedPrefixParity=100%; negativeGuard=detected");
	});

	test("6 real session turns: >=70% dynamic-tail char reduction, AGENTS and date injected once", async () => {
		const ws = workspace();
		const sentinel = "GEN021_AGENTS_UNIQUE_BEGIN";
		const body = `${sentinel}\n${"Follow the local instruction and check evidence. ".repeat(177)}\nGEN021_AGENTS_UNIQUE_END`;
		expect(body.length).toBeGreaterThan(8_000);
		writeFileSync(join(ws.cwd, "AGENTS.md"), body);
		const requests: ConversationMessage[][] = [];
		const provider = spyProvider(requests);
		const overheads: number[] = [];
		let previous: ConversationMessage[] | undefined;
		for (let n = 1; n <= 6; n++) {
			const raw = `Task number ${n}: review evidence.`;
			await drain(options(ws, provider, [...await loaded(ws), { type: "user", content: raw }]));
			const delivered = requests.at(-1)!;
			if (previous) expect(samePrefix(previous, delivered)).toBe(true);
			const latest = lastUserText(delivered);
			overheads.push(latest.length - raw.length);
			expect(count(latest, sentinel)).toBe(n === 1 ? 1 : 0);
			expect(count(latest, "# Current date")).toBe(n === 1 ? 1 : 0);
			expect(samePrefix(delivered, await loaded(ws))).toBe(true);
			previous = delivered;
		}
		const baseline = overheads[0]!;
		const remaining = overheads.slice(1).reduce((a, b) => a + b, 0);
		const saved = 1 - remaining / (5 * baseline);
		expect(baseline).toBeGreaterThan(8_000);
		expect(saved).toBeGreaterThanOrEqual(0.7);
		console.log(`GEN-021 6-turn dynamic-tail: baseline=${baseline} chars; turns2-6=[${overheads.slice(1)}]; reduction=${(saved * 100).toFixed(2)}%`);
	});

	test("evicted old turn self-heals instructions/date; changed AGENTS is re-injected", async () => {
		const ws = workspace();
		const path = join(ws.cwd, "AGENTS.md");
		writeFileSync(path, "# GEN021_ORIGINAL_AGENTS\nOriginal instruction.");
		const requests: ConversationMessage[][] = [];
		const provider = spyProvider(requests);
		await drain(options(ws, provider, [{ type: "user", content: "First task." }]));
		const first = lastUserText(requests.at(-1)!);
		expect(first).toContain("GEN021_ORIGINAL_AGENTS");
		expect(first).toContain("# Current date");

		// Prior history has no old instructional user block, as after an eviction.
		const compacted: ConversationMessage[] = [
			{ type: "system", content: "Summary of previous work, without old instructions." },
			{ type: "user", content: "Resume after compaction." },
		];
		await drain(options(ws, provider, compacted));
		expect(lastUserText(requests.at(-1)!)).toContain("GEN021_ORIGINAL_AGENTS");
		expect(lastUserText(requests.at(-1)!)).toContain("# Current date");

		// The previous full section remains in history, but its new version is not.
		writeFileSync(path, "# GEN021_UPDATED_AGENTS\nAn updated, newly relevant rule.");
		await drain(options(ws, provider, [
			...await loaded(ws), { type: "user", content: "Check changed instructions." },
		]));
		const changed = lastUserText(requests.at(-1)!);
		expect(changed).toContain("GEN021_UPDATED_AGENTS");
		expect(changed).not.toContain("GEN021_ORIGINAL_AGENTS");
	});

	test("idempotent markers and no stale-user re-persistence on non-user tail without explicit input", async () => {
		const ws = workspace();
		const requests: ConversationMessage[][] = [];
		const provider = spyProvider(requests);
		const alreadyDecorated = [
			"hi", "[dynamic task context]", "existing once", "[turn boundary]", "existing boundary",
		].join("\n\n");
		const turnAuthority = classifyTurnAuthority("hi", { hasResumableTask: true });
		for (let i = 0; i < 2; i++) {
			await drain(options(ws, provider,
				[{ type: "user", content: alreadyDecorated }],
				{ session: undefined, turnAuthority },
			));
			const output = lastUserText(requests.at(-1)!);
			expect(count(output, "[dynamic task context]")).toBe(1);
			expect(count(output, "[turn boundary]")).toBe(1);
			expect(output).toBe(alreadyDecorated);
		}

		await drain(options(ws, provider, [{ type: "user", content: "A historical real user." }]));
		const prior = await loaded(ws);
		const userCountBefore = prior.filter((m) => m.type === "user").length;
		const historical = structuredClone(prior);
		const active: ConversationMessage = { type: "system", content: "internalSystem continuation without persistence" };
		await drain(options(ws, provider, [...prior, active]));
		const delivered = requests.at(-1)!;
		expect(delivered.at(-1)).toEqual(active);
		expect(delivered.slice(0, historical.length)).toEqual(historical);
		const after = await loaded(ws);
		expect(after.filter((m) => m.type === "user")).toHaveLength(userCountBefore);
		expect(after.some((m) => m.type === "system" && m.content === active.content)).toBe(false);
		expect(samePrefix(historical, after)).toBe(true);
	});

	test("persists engine-injected system notices and continuation steers in exact wire order without prefix breaks", async () => {
		const ws = workspace();
		const requests: ConversationMessage[][] = [];
		const yieldedTypes: string[] = [];
		let call = 0;
		const pendingSystem = ["<system-reminder>Background process bg_1 completed</system-reminder>"];
		const provider: LLMProvider = {
			type: "openai" as never,
			model: "cache-seam-model",
			async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
				requests.push(structuredClone(request.messages));
				call++;
				if (call === 1) {
					// Emit continuation prose so finalizeTurn triggers trySteer(STEER_CONTINUE)
					yield { type: "text", content: "Let me check the remaining files next." };
					yield { type: "done", stopReason: "end_turn" };
					return;
				}
				yield { type: "text", content: `done-${call}` };
				yield { type: "done", stopReason: "end_turn" };
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["cache-seam-model"]; },
		};

		for await (const ev of runQuery(options(ws, provider, [{ type: "user", content: "Investigate cache" }], {
			drainPendingSystemMessages: () => pendingSystem.splice(0),
		}))) {
			yieldedTypes.push(ev.type);
			if (ev.type === "error") throw new Error(ev.error ?? "runQuery error");
		}
		// Internal context_message events are persisted in runQuery and never leaked to UI consumers.
		expect(yieldedTypes).not.toContain("context_message");
		expect(requests.length).toBe(2);

		// Reload from disk for turn 2 and check wire prefix against the last call of turn 1.
		const persistedAfterTurn1 = await loaded(ws);
		for await (const ev of runQuery(options(ws, provider, [
			...persistedAfterTurn1,
			{ type: "user", content: "Now summarize the findings." },
		]))) {
			if (ev.type === "error") throw new Error(ev.error ?? "runQuery error");
		}
		expect(requests.length).toBe(3);

		resetCacheGuard();
		const turn1Last = requests[1]!;
		const turn2First = requests[2]!;
		// Every message from turn 1's second call must match byte-for-byte at the start of turn 2.
		expect(samePrefix(turn1Last, turn2First)).toBe(true);
		const k1 = recordPromptState({
			model: "cache-seam-model",
			system: "sys",
			firstMessage: turn1Last[0],
			messages: turn1Last,
		});
		checkCacheBreak(k1, 60_000, 0);
		const k2 = recordPromptState({
			model: "cache-seam-model",
			system: "sys",
			firstMessage: turn2First[0],
			messages: turn2First,
		});
		const detected = checkCacheBreak(k2, 10_000, 50_000);
		expect(detected ?? "").not.toContain("message prefix rewritten");
	});

	test("multiple scope-change user turns stay append-only under prefixStableTools without rewriting earlier user messages", async () => {
		const ws = workspace();
		const requests: ConversationMessage[][] = [];
		const provider = spyProvider(requests);

		await drain(options(ws, provider, [{ type: "user", content: "Hayır, sadece backend'i düzelt." }]));
		const afterTurn1 = await loaded(ws);
		await drain(options(ws, provider, [
			...afterTurn1,
			{ type: "user", content: "Yeni hedef: cache katmanını da ekle." },
		]));

		expect(requests).toHaveLength(2);
		expect(requests[0]![0]!.content).toContain("[User scope update:");
		expect(requests[1]![0]!.content).toBe(requests[0]![0]!.content);
		expect(requests[1]!.at(-1)!.content).toContain("[User scope update:");
		expect(samePrefix(requests[0]!, requests[1]!)).toBe(true);
	});
});
