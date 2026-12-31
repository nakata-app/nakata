import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import {
	extractSemanticFacts,
	isSemanticMemoryCandidate,
	retrieveSemanticSlotCandidates,
	semanticFactCanonicalKey,
	writeSemanticFacts,
} from "./semantic-facts.ts";
import type { FetchLike } from "./mnemonics-turn.ts";

const PREV_ENABLED = process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
const PREV_SMALL = process.env.SVELKA_SMALL_FAST_MODEL;

function fakeProvider(
	output: string,
	onRequest?: (request: Parameters<LLMProvider["completeSync"]>[0]) => void,
): LLMProvider {
	return {
		type: "openai",
		model: "gpt-6-sol",
		async *complete() {},
		async completeSync(request) {
			onRequest?.(request);
			return output;
		},
		async healthCheck() { return true; },
		async listModels() { return ["gpt-6-sol"]; },
	};
}

function testFact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		entity: "nakata",
		attribute: "default_model",
		value: "gpt-6-sol",
		statement: "Nakata defaults to GPT-6 Sol.",
		scope: "project",
		confidence: 0.95,
		evidence: ["user"],
		...overrides,
	};
}

beforeEach(() => {
	delete process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
	delete process.env.SVELKA_SMALL_FAST_MODEL;
});

afterEach(() => {
	if (PREV_ENABLED === undefined) delete process.env.NAKATA_MEMORY_SEMANTIC_FACTS;
	else process.env.NAKATA_MEMORY_SEMANTIC_FACTS = PREV_ENABLED;
	if (PREV_SMALL === undefined) delete process.env.SVELKA_SMALL_FAST_MODEL;
	else process.env.SVELKA_SMALL_FAST_MODEL = PREV_SMALL;
});

describe("semantic memory candidate gate", () => {
	it("skips generic control turns but accepts durable short decisions", () => {
		expect(isSemanticMemoryCandidate("go")).toBe(false);
		expect(isSemanticMemoryCandidate("devam")).toBe(false);
		expect(isSemanticMemoryCandidate("/reset")).toBe(false);
		expect(isSemanticMemoryCandidate("use sol")).toBe(true);
	});
});

describe("semantic fact extraction", () => {
	it("uses the configured model on the same provider for semantic extraction", async () => {
		let seenModel = "";
		const provider: LLMProvider = {
			type: "deepseek",
			model: "deepseek-v4-pro",
			async *complete() {},
			async completeSync(request) {
				seenModel = request.model;
				return "[]";
			},
			async healthCheck() { return true; },
			async listModels() { return ["deepseek-v4-pro", "deepseek-v4.1-flash"]; },
		};
		await extractSemanticFacts({
			provider,
			model: "deepseek-v4-pro",
			userText: "Deployment codename is heliotrope-47.",
			assistantText: "Confirmed.",
		});
		expect(seenModel).toBe("deepseek-v4-pro");
	});

	it("keeps the utility call on the provider family and filters weak facts", async () => {
		process.env.SVELKA_SMALL_FAST_MODEL = "deepseek-v4-flash";
		let seenModel = "";
		const provider = fakeProvider(JSON.stringify([
			{
				entity: "nakata",
				attribute: "default_model",
				value: "gpt-6-sol",
				statement: "Nakata uses GPT-6 Sol as the default model.",
				scope: "project",
				confidence: 0.96,
				evidence: ["user", "assistant"],
			},
			{
				entity: "nakata",
				attribute: "theme",
				value: "dark",
				statement: "Nakata uses a dark theme.",
				scope: "project",
				confidence: 0.4,
				evidence: ["assistant"],
			},
		]), (request) => { seenModel = request.model; });

		const facts = await extractSemanticFacts({
			provider,
			model: "gpt-6-sol",
			userText: "From now on use GPT-6 Sol.",
			assistantText: "Updated and verified.",
		});

		expect(seenModel).toBe("gpt-6-sol");
		expect(facts).toHaveLength(1);
		expect(facts[0]?.attribute).toBe("default_model");
		expect(facts[0]?.confidence).toBe(0.96);
	});

	it("recovers a complete fact from a truncated array and ignores an invented slot label", async () => {
		const provider = fakeProvider(`[
  {
    "slot_key": "project_deployment_codename",
    "entity": "project",
    "attribute": "deployment_codename",
    "value": "heliotrope-47",
    "statement": "The deployment codename for this project is heliotrope-47.",
    "scope": "project",
    "confidence": 0.95,
    "evidence": ["user"]
  },
  {
    "slot_key": "partial",
    "entity": "marker",
    "attribute": "content",
    "value": "OK",
    "statement": "`);
		const facts = await extractSemanticFacts({
			provider,
			userText: "The deployment codename is heliotrope-47.",
			assistantText: "Confirmed.",
		});
		expect(facts).toHaveLength(1);
		expect(facts[0]?.value).toBe("heliotrope-47");
		expect(facts[0]?.slotKey).toBeUndefined();
	});

	it("rejects model-extracted credentials in entity, value or statement before Mnemonics ingest", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		const cases = [
			{ entity: "Bearer " + "A".repeat(32) },
			{ value: "sk-proj-" + "B".repeat(30) },
			{ statement: "Authorization: Bearer " + "C".repeat(32) },
		];
		for (const secret of cases) {
			let ingests = 0;
			const fetchImpl: FetchLike = async (input) => {
				if (String(input).endsWith("/retrieve")) {
					return new Response(JSON.stringify({ results: [] }), { status: 200 });
				}
				ingests++;
				return new Response("{}", { status: 200 });
			};
			const result = await writeSemanticFacts({
				provider: fakeProvider(JSON.stringify([testFact(secret)])),
				userText: "Our default model is GPT-6 Sol.",
				assistantText: "Configuration verified.",
				cwd: "/repo/a",
				sessionId: "secret-test",
				outcome: "VERIFIED",
				url: "http://memory",
				fetchImpl,
			});
			expect(result).toEqual({ extracted: 0, stored: 0, failed: false });
			expect(ingests).toBe(0);
		}
	});

	it("deduplicates all facts before applying the quota using canonical entities and highest confidence", async () => {
		const provider = fakeProvider(JSON.stringify([
			testFact({ entity: "Nakata  CLI", confidence: 0.81, value: "old" }),
			testFact({ entity: "nakata cli", confidence: 0.99, value: "new" }),
			testFact({ entity: "release", attribute: "status", value: "stable" }),
			testFact({ entity: "builder", attribute: "engine", value: "bun" }),
		]));
		const facts = await extractSemanticFacts({
			provider, userText: "The settings are updated and verified.",
			assistantText: "Configuration confirmed.",
		});
		expect(facts).toHaveLength(3);
		expect(facts[0]?.value).toBe("new");
		expect(facts[0]?.confidence).toBe(0.99);
		expect(facts.map((fact) => fact.attribute)).toEqual(["default_model", "status", "engine"]);
	});

	it("recovers fenced facts after bracketed prose and standalone arrays after numbered prose", async () => {
		const array = JSON.stringify([testFact()]);
		const fence = String.fromCharCode(96).repeat(3);
		for (const output of [
			"Here [note]:\n" + fence + "json\n" + array + "\n" + fence,
			"Note [1]: " + array,
			"Here [note]: " + array,
		]) {
			const facts = await extractSemanticFacts({
				provider: fakeProvider(output),
				userText: "Our default model is GPT-6 Sol.",
				assistantText: "Confirmed.",
			});
			expect(facts).toHaveLength(1);
			expect(facts[0]?.value).toBe("gpt-6-sol");
		}
	});

	it("accepts fenced JSON and deduplicates one canonical slot", async () => {
		const provider = fakeProvider("```json\n" + JSON.stringify([
			{
				entity: "nakata",
				attribute: "default_model",
				value: "gpt-6-luna",
				statement: "Nakata uses Luna.",
				scope: "project",
				confidence: 0.8,
				evidence: ["user"],
			},
			{
				entity: "nakata",
				attribute: "default_model",
				value: "gpt-6-sol",
				statement: "Nakata uses Sol.",
				scope: "project",
				confidence: 0.97,
				evidence: ["user"],
			},
		]) + "\n```");
		const facts = await extractSemanticFacts({
			provider,
			userText: "Use Sol instead of Luna.",
			assistantText: "Done.",
		});
		expect(facts).toHaveLength(1);
		expect(facts[0]?.value).toBe("gpt-6-sol");
	});
});

describe("semantic canonical slots", () => {
	const fact = {
		entity: "nakata",
		attribute: "default_model",
		scope: "project" as const,
	};
	it("is stable across value changes but project-scoped across workspaces", () => {
		const a = semanticFactCanonicalKey(fact, "/repo/a");
		const b = semanticFactCanonicalKey(fact, "/repo/a/");
		const c = semanticFactCanonicalKey(fact, "/repo/b");
		expect(a).toBe(b);
		expect(a).not.toBe(c);
	});

	it("preserves root cwd while folding NFKC spacing and Turkish dotted-I forms", () => {
		expect(semanticFactCanonicalKey(fact, "/"))
			.not.toBe(semanticFactCanonicalKey(fact, ""));
		const target = { ...fact, entity: "istanbul cli" };
		for (const entity of ["İSTANBUL  CLI", "I\u0307stanbul cli", "ｉｓｔａｎｂｕｌ cli"]) {
			expect(semanticFactCanonicalKey({ ...fact, entity }, "/repo/a"))
				.toBe(semanticFactCanonicalKey(target, "/repo/a"));
		}
	});

	it("keeps personal slots stable across project cwd", () => {
		const personal = { ...fact, scope: "personal" as const };
		expect(semanticFactCanonicalKey(personal, "/repo/a"))
			.toBe(semanticFactCanonicalKey(personal, "/repo/b"));
	});
});

describe("semantic fact writeback", () => {
	it("keeps the first ranked result per canonical slot without wasting the eight-slot quota", async () => {
		const keys = Array.from({ length: 8 }, (_, index) =>
			semanticFactCanonicalKey({
				entity: "nakata",
				attribute: "slot_" + index,
				scope: "project",
			}, "/repo/a"));
		const results = [
			{ summary: "First wins.", meta: { kind: "fact", scope: "project", project: "/repo/a/", canonical_key: keys[0] } },
			{ summary: "Duplicate loses.", meta: { kind: "fact", scope: "project", project: "/repo/a", canonical_key: keys[0] } },
			...keys.slice(1).map((key, index) => ({
				summary: "Unique " + index,
				meta: { kind: "fact", scope: "project", project: "/repo/a", canonical_key: key },
			})),
		];
		const options = {
			provider: fakeProvider("[]"),
			userText: "Remember the project settings.",
			assistantText: "Settings confirmed.",
			cwd: "/repo/a/",
			sessionId: "dedup-test",
		};
		const response = await retrieveSemanticSlotCandidates(
			"http://memory", options,
			async () => new Response(JSON.stringify({ results }), { status: 200 }),
		);
		expect(response.ok).toBe(true);
		expect(response.candidates).toHaveLength(8);
		expect(response.candidates.map((item) => item.canonicalKey)).toEqual(keys);
		expect(response.candidates[0]?.statement).toBe("First wins.");
	});

	it("writes normalized project metadata for trailing slash and root cwd", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		for (const [cwd, expected] of [["/repo/a/", "/repo/a"], ["/", "/"]] as const) {
			let ingest: Record<string, unknown> | undefined;
			const fetchImpl: FetchLike = async (input, init) => {
				if (String(input).endsWith("/retrieve")) {
					return new Response(JSON.stringify({ results: [] }), { status: 200 });
				}
				ingest = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(JSON.stringify({ ok: true, ids: [1], stored: 1 }), { status: 200 });
			};
			const result = await writeSemanticFacts({
				provider: fakeProvider(JSON.stringify([testFact()])),
				userText: "Use GPT-6 Sol for Nakata.",
				assistantText: "Verified.",
				cwd, sessionId: "normalization-test", outcome: "VERIFIED",
				url: "http://memory", fetchImpl,
			});
			expect(result).toEqual({ extracted: 1, stored: 1, failed: false });
			const meta = ingest?.meta as Record<string, unknown>;
			expect(meta.project).toBe(expected);
			expect(meta.cwd).toBe(expected);
			expect(ingest?.canonical_key).toBe(semanticFactCanonicalKey({
				entity: "nakata", attribute: "default_model", scope: "project",
			}, cwd));
		}
	});

	it("writes verified facts through Mnemonics canonical ingest", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		let seenUrl = "";
		let seenBody: any;
		const provider = fakeProvider(JSON.stringify([
			{
				entity: "whatsapp_command",
				attribute: "model",
				value: "gpt-6-sol",
				statement: "The WhatsApp command channel uses GPT-6 Sol.",
				scope: "project",
				confidence: 0.99,
				evidence: ["user", "assistant"],
			},
		]));
		const fetchImpl: FetchLike = async (input, init) => {
			seenUrl = String(input);
			seenBody = JSON.parse(String(init?.body));
			if (seenUrl.endsWith("/retrieve")) {
				return new Response(JSON.stringify({ results: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ canonical: { id: 9, action: "add" } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		const result = await writeSemanticFacts({
			provider,
			userText: "Use GPT-6 Sol for WhatsApp.",
			assistantText: "Configured and verified.",
			cwd: "/repo",
			sessionId: "s1",
			outcome: "VERIFIED",
			url: "http://memory",
			fetchImpl,
		});
		expect(result).toEqual({ extracted: 1, stored: 1, failed: false });
		expect(seenUrl).toBe("http://memory/ingest");
		expect(seenBody.canonical_key).toStartWith("nakata:fact:v1:project:");
		expect(seenBody.meta.kind).toBe("fact");
		expect(seenBody.meta.confidence).toBe(0.99);
		expect(seenBody.meta.source_ids).toEqual(["s1:user", "s1:assistant"]);
	});

	it("does not call the model when disabled", async () => {
		let called = false;
		const provider = fakeProvider("[]", () => { called = true; });
		const result = await writeSemanticFacts({
			provider,
			userText: "Use GPT-6 Sol.",
			assistantText: "Done.",
			cwd: "/repo",
			sessionId: "s1",
			outcome: "VERIFIED",
			url: "http://memory",
			fetchImpl: async () => new Response("{}", { status: 200 }),
		});
		expect(result).toEqual({ extracted: 0, stored: 0, failed: false });
		expect(called).toBe(false);
	});

	it("rejects empty or unacknowledged HTTP 200 ingest responses when writing facts", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		for (const payload of [{ ok: false }, { ok: true, ids: [], stored: 0 }, {}]) {
			const result = await writeSemanticFacts({
				provider: fakeProvider(JSON.stringify([testFact()])),
				userText: "Use GPT-6 Sol for Nakata.",
				assistantText: "Verified.",
				cwd: "/repo/a",
				sessionId: "reject-empty-ingest",
				outcome: "VERIFIED",
				url: "http://memory",
				fetchImpl: async (input) => {
					if (String(input).endsWith("/retrieve")) {
						return new Response(JSON.stringify({ results: [] }), { status: 200 });
					}
					return new Response(JSON.stringify(payload), { status: 200 });
				},
			});
			expect(result).toEqual({ extracted: 1, stored: 0, failed: true });
		}
	});

	it("fails open on malformed model output", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		const result = await writeSemanticFacts({
			provider: fakeProvider("not-json"),
			userText: "Use GPT-6 Sol.",
			assistantText: "Done and verified.",
			cwd: "/repo",
			sessionId: "s1",
			outcome: "VERIFIED",
			url: "http://memory",
			fetchImpl: async () => new Response("{}", { status: 200 }),
		});
		expect(result).toEqual({ extracted: 0, stored: 0, failed: true });
	});

	it("posts multiple extracted facts concurrently and tracks partial failure accurately", async () => {
		process.env.NAKATA_MEMORY_SEMANTIC_FACTS = "1";
		let inFlight = 0;
		let maxInFlight = 0;
		let ingestCount = 0;
		const result = await writeSemanticFacts({
			provider: fakeProvider(JSON.stringify([
				{ slot_key: null, entity: "e1", attribute: "attr_a", value: "1", statement: "fact 1", scope: "personal", confidence: 0.9, evidence: ["user"] },
				{ slot_key: null, entity: "e2", attribute: "attr_b", value: "2", statement: "fact 2", scope: "personal", confidence: 0.9, evidence: ["user"] },
				{ slot_key: null, entity: "e3", attribute: "attr_c", value: "3", statement: "fact 3", scope: "personal", confidence: 0.9, evidence: ["user"] },
			])),
			userText: "Remember three facts for future runs.",
			assistantText: "Confirmed all three.",
			cwd: "/repo",
			sessionId: "s-conc",
			outcome: "VERIFIED",
			url: "http://memory",
			fetchImpl: async (input) => {
				if (String(input).endsWith("/retrieve")) {
					return new Response(JSON.stringify({ results: [] }), { status: 200 });
				}
				inFlight++;
				if (inFlight > maxInFlight) maxInFlight = inFlight;
				const idx = ++ingestCount;
				await Bun.sleep(20);
				inFlight--;
				if (idx === 2) return new Response("fail", { status: 500 });
				return new Response(JSON.stringify({ ids: [idx] }), { status: 200 });
			},
		});
		expect(maxInFlight).toBeGreaterThanOrEqual(2);
		expect(result).toEqual({ extracted: 3, stored: 2, failed: true });
	});
});
