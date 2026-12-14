import type { LocalCommand } from "../types.ts";
import { createProvider, resolveProviderConfig } from "../../provider/index.ts";
import type { LLMProvider } from "../../provider/provider.ts";
import type {
	ConversationMessage,
	ToolCall,
	ToolDefinition,
} from "../../types/core.ts";

// /cothink [--model M]... [--effort low|off|medium|high]...
// Run the think-tool scratchpad reasoning benchmark directly on Nakata's own
// provider layer — no external gateway required. Each model × effort runs two
// conditions: "assisted" (a scratchpad `think` tool is forced on the first
// round) and "control" (no tool, CoT prompt only). Answers are graded against
// a deterministic target so the comparison is objective.

const MAX_TURNS = 8;
const MAX_TOKENS = 16_384;
const DEFAULT_EFFORTS = ["off", "low"];

const THINK_TOOL: ToolDefinition = {
	name: "think",
	description:
		"Use as a scratchpad for reasoning before answering. It is recorded separately from the answer.",
	parametersJsonSchema: {
		type: "object",
		properties: { thoughts: { type: "string" } },
		required: ["thoughts"],
		additionalProperties: false,
	},
};

const NUMBER_THEORY_TASK = `\
Let M be the set of ordered triples (x, y, z) of positive integers with
x <= y <= z and

    x^2 + y^2 + z^2 = 3xyz.

A Vieta mutation replaces one coordinate by the other root of the corresponding
quadratic; for example, (x, y, z) -> (x, y, 3xy - z), followed by reordering.
Let G be the simple graph on M whose edges are these mutations.

A collaborator makes three claims:

A. Every vertex of G is reachable from (1, 1, 1).
B. Oriented away from (1, 1, 1), G is a full binary tree.
C. The coordinates at every vertex are pairwise coprime and all odd.

Write a self-contained referee report of at most 1,200 words that decides each
claim and repairs every false one. Your report must:

1. prove the required descent directly from the equation, without citing the
   Markov theorem; justify integrality, positivity, strict decrease, and every
   equality or boundary case when the largest coordinate is mutated;
2. state the exact rooted-tree and child-count result, proving that there are
   no unmentioned repeated-coordinate exceptions;
3. give and prove the exact coordinate possibilities modulo 4, as well as the
   coprimality conclusion; and
4. list every vertex with z <= 100 and prove the list is complete using the
   tree structure rather than an asserted computer search.

Do not write code, appeal to a database of Markov triples, or replace a proof
with a theorem citation. Distinguish established lemmas from checked examples.

At the very end of your report, output exactly one line containing a JSON
object with keys A, B, and C, whose boolean values are your final
true/false decisions for the claims above. The JSON line must be the last
thing you produce.
`;

const BASE_DEVELOPER =
	"Solve the user task exactly and follow its output format.";
const ASSISTED_DEVELOPER =
	"Solve the user task exactly and follow its output format. Use think as a scratchpad for reasoning before answering. It is recorded separately from the answer.";

export interface CothinkOutcome {
	text: string | null;
	notes: string[];
	/** Total native (non-tool) reasoning characters streamed by the model. */
	nativeThinkingChars: number;
	error: string | null;
}

/** Deterministic target verdicts for the claims as written. A is true, while
 *  B and C are false because of the one-child boundary and (1,1,2). */
export function expectedAnswer(): Record<string, boolean> {
	return { A: true, B: false, C: false };
}

export function grade(text: string, expected: Record<string, boolean>): string {
	const raw = text.trimEnd().split(/\n/).at(-1)?.trim() ?? "";
	if (!raw.startsWith("{") || !raw.endsWith("}")) return "missing verdict JSON";
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return `invalid JSON (${error instanceof Error ? error.message : String(error)})`;
	}
	if (typeof parsed !== "object" || parsed === null) return "wrong JSON shape";
	const record = parsed as Record<string, unknown>;
	const actualKeys = Object.keys(record).sort().join(",");
	const expectedKeys = Object.keys(expected).sort().join(",");
	if (actualKeys !== expectedKeys) return "wrong JSON shape";
	for (const key of Object.keys(expected)) {
		if (record[key] !== expected[key]) {
			return `incorrect (${key}: expected ${expected[key]})`;
		}
	}
	return "correct";
}

function think(call: ToolCall, notes: string[]): string {
	let thoughts: string;
	try {
		const input = call.input as { thoughts?: unknown } | null;
		thoughts =
			input && typeof input.thoughts === "string"
				? input.thoughts
				: "The tool call did not contain string thoughts.";
	} catch {
		thoughts = "The tool call did not contain valid thoughts.";
	}
	notes.push(thoughts.slice(0, 2_000));
	return JSON.stringify({
		recorded: notes.length,
		scratchpad: notes,
		next:
			"Resolve a listed proof obligation or test a claimed invariant before drafting. Call again only for materially new proof state.",
	});
}

/** Run one condition (assisted or control) to completion via a Nakata provider. */
export async function runCondition(
	provider: LLMProvider,
	model: string,
	effort: string,
	useThink: boolean,
): Promise<CothinkOutcome> {
	const notes: string[] = [];
	let nativeThinkingChars = 0;
	// No CoT prompt-injection: the model's own reasoning behaviour (native
	// thinking stream) is the thing being measured. The developer line only
	// sets the assisted/control difference — whether a scratchpad tool exists.
	const systemPrompt = useThink ? ASSISTED_DEVELOPER : BASE_DEVELOPER;
	const messages: ConversationMessage[] = [{ type: "user", content: NUMBER_THEORY_TASK }];
	const tools = useThink ? [THINK_TOOL] : [];
	for (let turn = 0; turn < MAX_TURNS; turn++) {
		let text = "";
		const toolCalls: ToolCall[] = [];
		let failed: string | undefined;
		try {
			for await (const ev of provider.complete({
				model,
				systemPrompt,
				messages,
				tools,
				toolChoice: useThink && turn === 0 ? "required" : undefined,
				reasoningEffort: effort === "off" ? undefined : (effort as "low" | "medium" | "high"),
				maxTokens: MAX_TOKENS,
			})) {
				if (ev.type === "text" && ev.content) text += ev.content;
				if (ev.type === "thinking" && ev.content) nativeThinkingChars += ev.content.length;
				if (ev.type === "tool_call" && ev.toolCall) toolCalls.push(ev.toolCall);
				if (ev.type === "error") failed = ev.error;
			}
		} catch (error) {
			return {
				text: null,
				notes,
				nativeThinkingChars,
				error: error instanceof Error ? error.message : String(error),
			};
		}
		if (failed) return { text: null, notes, nativeThinkingChars, error: failed };
		if (toolCalls.some((call) => call.name !== THINK_TOOL.name)) {
			const unexpected = toolCalls.find((call) => call.name !== THINK_TOOL.name)!.name;
			return { text: null, notes, nativeThinkingChars, error: `unexpected tool call: ${unexpected}` };
		}
		if (toolCalls.length === 0) {
			if (useThink && notes.length === 0) {
				return { text: null, notes, nativeThinkingChars, error: "think tool was not called" };
			}
			return { text, notes, nativeThinkingChars, error: null };
		}
		messages.push({ type: "assistant", content: text, toolCalls });
		for (const call of toolCalls) {
			messages.push({
				type: "tool_result",
				toolCallId: call.id,
				toolName: call.name,
				content: think(call, notes),
			});
		}
	}
	return { text: null, notes, nativeThinkingChars, error: `model exceeded ${MAX_TURNS} tool rounds` };
}

export function summarize(outcome: CothinkOutcome, expected: Record<string, boolean>): string[] {
	const lines: string[] = [];
	if (outcome.error !== null) {
		lines.push(`request failed: ${outcome.error}`);
		return lines;
	}
	if (outcome.text !== null) {
		const verdict = grade(outcome.text, expected);
		lines.push(`grade: ${verdict}`);
	}
	lines.push(`think calls: ${outcome.notes.length}`);
	for (const [index, note] of outcome.notes.entries()) {
		lines.push(`scratchpad ${index + 1}: ${note}`);
	}
	lines.push(`native reasoning: ${outcome.nativeThinkingChars} chars`);
	return lines;
}

export const cothinkCommand: LocalCommand = {
	type: "local",
	name: "cothink",
	description:
		"Run the think-tool scratchpad reasoning benchmark on Nakata's own provider: assisted (think tool) vs control, per model × effort. Usage: /cothink [--model M]... [--effort off|low|medium|high]...",
	interactiveOnly: false,
	async execute(input, ctx) {
		const models: string[] = [];
		const efforts: string[] = [];
		for (let i = 0; i < input.args.length; i++) {
			const arg = input.args[i]!;
			if (arg === "--model") {
				const value = input.args[++i];
				// A following flag is NOT a value: /cothink --model --effort low
				// used to swallow "--effort" as the model name and then reject the
				// orphaned "low" as unknown.
				if (!value || value.startsWith("--")) {
					return { content: '--model needs a value. Example: /cothink --model glm-5.3-flash --effort low', isError: true };
				}
				models.push(value);
			} else if (arg === "--effort") {
				const value = input.args[++i];
				if (!value || value.startsWith("--")) {
					return { content: '--effort needs a value (off|low|medium|high). Example: /cothink --effort low', isError: true };
				}
				efforts.push(value);
			} else {
				return {
					content: `Unknown argument "${arg}". /cothink accepts flags only, not free text. Example: /cothink --model glm-5.3-flash --effort low`,
					isError: true,
				};
			}
		}
		const picked = models.length > 0 ? models : [ctx.model];
		const effortSet = efforts.length > 0 ? efforts : DEFAULT_EFFORTS;
		const expected = expectedAnswer();
		const out: string[] = [];
		for (const model of picked) {
			const cfg = resolveProviderConfig(model, { explicit: models.length > 0 });
			// Own concurrency lane: the benchmark never borrows the main agent's
			// per-endpoint slots, so a long /cothink run cannot stall an
			// interactive turn on the same endpoint.
			const provider = createProvider(
				cfg,
				`cothink|${cfg.type}|${cfg.baseUrl ?? ""}|${cfg.model}`,
			);
			out.push(`model: ${model} · provider: ${cfg.type} · endpoint: ${cfg.baseUrl ?? "(default)"}`);
			for (const effort of effortSet) {
				out.push(`reasoning effort: ${effort}`);
				for (const [label, useThink] of [
					["assisted · think", true],
					["control · no tool", false],
				] as const) {
					out.push(`— ${label} —`);
					// Live progress so the UI is not frozen for the whole matrix: one
					// line per (model × effort × condition) before the LLM call runs.
					ctx.onProgress?.(`${model} · effort ${effort} · ${label}…`);
					const outcome = await runCondition(provider, cfg.model, effort, useThink);
					if (outcome.error !== null) {
						out.push(`request failed: ${outcome.error}`);
						continue;
					}
					if (outcome.text !== null) {
						// Trim the answer to a readable window; the full text is long.
						const trimmed =
							outcome.text.length > 2_000
								? `${outcome.text.slice(0, 2_000)}…(${outcome.text.length - 2_000} chars omitted)`
								: outcome.text;
						out.push(`answer: ${trimmed}`);
					}
					out.push(...summarize(outcome, expected));
				}
			}
		}
		return { content: out.join("\n") };
	},
};
