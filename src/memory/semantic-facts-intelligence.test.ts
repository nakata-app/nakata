import { describe, expect, it } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import {
	extractSemanticFacts,
	retrieveSemanticSlotCandidates,
	semanticFactCanonicalKey,
	writeSemanticFacts,
} from "./semantic-facts.ts";
import type { FetchLike } from "./mnemonics-turn.ts";

function provider(output: string, capture?: (prompt: string) => void): LLMProvider {
	return {
		type: "openai",
		model: "gpt-6-sol",
		async *complete() {},
		async completeSync(request) {
			capture?.(String(request.messages[0]?.content ?? ""));
			return output;
		},
		async healthCheck() { return true; },
		async listModels() { return ["gpt-6-sol"]; },
	};
}

function fact(attribute: string, overrides: Record<string, unknown> = {}) {
	return {
		slot_key: null,
		entity: "Nakata CLI",
		attribute,
		value: "gpt-6-sol",
		statement: "Nakata CLI defaults to GPT-6 Sol.",
		scope: "project",
		confidence: 0.96,
		evidence: ["user"],
		...overrides,
	};
}

function options(assistantText = "Verified configuration.") {
	return {
		provider: provider("[]"),
		userText: "Remember verified project defaults.",
		assistantText,
		cwd: "/repo",
		sessionId: "gen040",
	};
}

const canonicalKey = (attribute: string) =>
	semanticFactCanonicalKey({ entity: "Nakata CLI", attribute, scope: "project" }, "/repo");

describe("GEN-040 attribute normalization / slot reuse (6/6 + aliases)", () => {
	it("normalizes all six formats without rejecting verified facts (6/6)", async () => {
		const cases: Array<[string, string]> = [
			["defaultModel", "default_model"],
			["DefaultModel", "default_model"],
			["default-model", "default_model"],
			["Default Model", "default_model"],
			["DEFAULT_MODEL", "default_model"],
			["varsayılanAğGeçidi", "varsayilan_ag_gecidi"],
		];
		let accepted = 0;
		for (const [attribute, normalized] of cases) {
			const result = await extractSemanticFacts({
				provider: provider(JSON.stringify([fact(attribute)])),
				userText: "Our project has a verified default model.",
				assistantText: "Verified default model.",
			});
			expect(result).toHaveLength(1);
			expect(result[0]?.attribute).toBe(normalized);
			expect(semanticFactCanonicalKey({
				entity: "Nakata CLI", attribute, scope: "project",
			}, "/repo")).toBe(canonicalKey(normalized));
			accepted++;
		}
		expect(accepted).toBe(6);
	});

	it("recovers the supplied canonical slot without a slot_key or with an invented label", async () => {
		const key = canonicalKey("default_model");
		for (const slot_key of [null, "nakata_default_model"]) {
			const facts = await extractSemanticFacts({
				provider: provider(JSON.stringify([fact("defaultModel", {
					slot_key, entity: "nakata  cli", value: "new-model",
				})])),
				userText: "Change the default model.",
				assistantText: "New model verified.",
				slotCandidates: [{
					canonicalKey: key, entity: "Nakata CLI", attribute: "default_model",
					scope: "project", statement: "Original model.",
				}],
			});
			expect(facts).toHaveLength(1);
			expect(facts[0]?.slotKey).toBe(key);
			expect(facts[0]?.entity).toBe("Nakata CLI");
			expect(facts[0]?.attribute).toBe("default_model");
		}
	});

	it("reuses the dotted-I entity alias and rejects cross-scope slot reuse", async () => {
		const key = semanticFactCanonicalKey({
			entity: "istanbul cli", attribute: "default_model", scope: "project",
		}, "/repo");
		const candidates = [{
			canonicalKey: key, entity: "istanbul cli", attribute: "default_model",
			scope: "project" as const, statement: "Original setting.",
		}];
		const extraction = async (scope: "project" | "personal") =>
			extractSemanticFacts({
				provider: provider(JSON.stringify([fact("Default Model", {
					entity: "İSTANBUL  CLI", scope,
				})])),
				userText: "The project default model is verified.",
				assistantText: "Confirmed.",
				slotCandidates: candidates,
			});
		expect((await extraction("project"))[0]?.slotKey).toBe(key);
		expect((await extraction("personal"))[0]?.slotKey).toBeUndefined();
	});
});

describe("GEN-040 pre-truncation, temporal and supersession rescue (5/5; 8/8)", () => {
	const slot = (index: number, meta: Record<string, unknown> = {}, id = index) => ({
		id,
		summary: "Verified slot " + index,
		meta: {
			kind: "fact", project: "/repo", scope: "project",
			canonical_key: canonicalKey("slot_" + index), ...meta,
		},
	});

	it("requests 60 candidates and rescues all 8 current slots beyond twelve filtered rows", async () => {
		const now = Date.now();
		const invalid = [
			...Array.from({ length: 3 }, (_, i) => slot(i + 100, { project: "/other-repo" })),
			...Array.from({ length: 3 }, (_, i) => slot(i + 110, { status: "superseded" })),
			...Array.from({ length: 3 }, (_, i) => slot(i + 120, { valid_until: now - 60_000 })),
			...Array.from({ length: 2 }, (_, i) => slot(i + 130, { valid_from: now + 60_000 })),
			slot(140, {}, 777),
		];
		const valid = Array.from({ length: 8 }, (_, i) =>
			slot(i, i === 0 ? { supersedes: [777] } : {}, 1000 + i));
		let requested: Record<string, unknown> | undefined;
		const fetchImpl: FetchLike = async (_url, init) => {
			requested = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(JSON.stringify({ results: [...invalid, ...valid] }), { status: 200 });
		};
		const result = await retrieveSemanticSlotCandidates("http://memory", options(), fetchImpl);
		expect(requested?.top_k).toBe(60);
		expect(requested?.candidate_k).toBe(60);
		expect(result.ok).toBe(true);
		expect(result.candidates).toHaveLength(8);
		expect(result.candidates.map((c) => c.canonicalKey)).toEqual(valid.map((row) => row.meta.canonical_key));
		expect(result.candidates.every((c) => c.scope === "project")).toBe(true);
	});

	it("ranks stronger evidence first and retains original daemon order on score ties", async () => {
		const rows = [
			slot(1, { confidence: 0.70, verified: true }),
			slot(2, { confidence: 0.98, verified: true, evidence_count: 3 }),
			slot(3, { confidence: 0.70, verified: true }),
			{ ...slot(1, { confidence: 0.99, verified: true }, 999), summary: "Higher-confidence duplicate wins" },
		];
		const result = await retrieveSemanticSlotCandidates("http://memory", options(),
			async () => new Response(JSON.stringify({ results: rows }), { status: 200 }));
		expect(result.candidates.map((c) => c.canonicalKey)).toEqual([
			canonicalKey("slot_2"), canonicalKey("slot_1"), canonicalKey("slot_3"),
		]);
		// Highest-confidence duplicate wins, independent of daemon position.
		expect(result.candidates[1]?.statement).toBe("Higher-confidence duplicate wins");
	});
});

describe("GEN-040 ephemeral leakage and evidence tail (4/4; q_leak=0)", () => {
	const leaks = [
		"/Users/dev/.nakata/worktrees/w1/src/file.ts",
		"/Users/dev/.nakata/peer-worktrees/p2/src/file.ts",
		"~/.svelka/worktrees/w3/src/file.ts",
		"/var/tmp/cache-123/data",
		"/private/var/folders/abc123/temp/file",
	];
	const rawPath = /(?:\/Users\/dev\/\.nakata\/|~\/\.svelka\/worktrees\/|\/var\/tmp\/|\/private\/var\/folders\/)/;

	it("sanitizes all five path families in both pieces of extraction evidence", async () => {
		let prompt = "";
		await extractSemanticFacts({
			provider: provider("[]", (p) => { prompt = p; }),
			userText: "Verified setting " + leaks.join(" "),
			assistantText: "Verified runbook: " + leaks.join(" "),
		});
		expect(rawPath.test(prompt)).toBe(false);
		expect(prompt).toContain("<worktree>");
		expect(prompt).toContain("<ephemeral>");
	});

	it("sanitizes extracted entity/value/statement and persisted ingest metadata", async () => {
		let payload: any;
		const fetchImpl: FetchLike = async (url, init) => {
			if (String(url).endsWith("/retrieve")) return new Response('{"results":[]}', { status: 200 });
			payload = JSON.parse(String(init?.body));
			return new Response(JSON.stringify({ ok: true, ids: [1], stored: 1 }), { status: 200 });
		};
		const prev = process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		try {
			const result = await writeSemanticFacts({
				...options("Verified runbook: sample path " + leaks[0]),
				provider: provider(JSON.stringify([fact("defaultModel", {
					entity: "Nakata " + leaks[1],
					value: "model " + leaks[2] + " and " + leaks[3],
					statement: "Verified in " + leaks[4] + ".",
				})])),
				outcome: "VERIFIED", url: "http://memory", fetchImpl,
			});
			expect(result).toEqual({ extracted: 1, stored: 1, failed: false });
			expect(rawPath.test(JSON.stringify(payload))).toBe(false);
			expect(payload.meta.value).toContain("<worktree>");
			expect(payload.texts[0]).toContain("<ephemeral>");
		} finally {
			if (prev === undefined) delete process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
			else process.env.NAKATA_MEMORY_SEMANTIC_FACTS = prev;
		}
	});

	it("rejects pure ephemeral values rather than storing placeholder-only facts", async () => {
		for (const value of ["/tmp/scratch-123", leaks[0]]) {
			const facts = await extractSemanticFacts({
				provider: provider(JSON.stringify([fact("default_model", { value })])),
				userText: "Our default model changed.",
				assistantText: "Verified.",
			});
			expect(facts).toHaveLength(0);
		}
	});

	it("preserves last-500-char verified runbook tail in long extraction and retrieval prompts", async () => {
		const tail = "Verified runbook: deployment_codename is heliotrope-99";
		const long = "Confirmed changes. " + "x".repeat(5_500) + " " + tail;
		let extractPrompt = "";
		await extractSemanticFacts({
			provider: provider("[]", (p) => { extractPrompt = p; }),
			userText: "Remember the verified deployment codename.",
			assistantText: long,
		});
		expect(extractPrompt).toContain(tail);
		expect(extractPrompt).toContain(" … ");
		expect(rawPath.test(extractPrompt)).toBe(false);
		let retrievalQuery = "";
		await retrieveSemanticSlotCandidates("http://memory", options(long), async (_url, init) => {
			retrievalQuery = (JSON.parse(String(init?.body)) as { query: string }).query;
			return new Response('{"results":[]}', { status: 200 });
		});
		expect(retrievalQuery).toContain(tail);
		expect(retrievalQuery).toContain(" … ");
	});
});