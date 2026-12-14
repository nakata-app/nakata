// Mock-engine test: drive runQuery's persistence with scripted provider turns
// and assert the on-disk JSONL never has an out-of-order / orphan tool pairing.
// Targets the exact shape that produced the replaying 400 in b9cffe9a (two
// separate tool turns), plus a parallel-tool turn.

import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readGitDiffStat, runQuery } from "../src/agent/query.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { createSession, projectDir, readSession } from "../src/session/store.ts";
import type { CompletionEvent, CompletionRequest, ConversationMessage, ToolCall } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

function hasOrphan(msgs: ConversationMessage[]): boolean {
	let owned = new Set<string>();
	for (const m of msgs) {
		if (m.type === "assistant") owned = new Set((m.toolCalls ?? []).map((t) => t.id));
		else if (m.type === "tool_result") {
			if (!owned.has(m.toolCallId)) return true;
			owned.delete(m.toolCallId);
		} else owned = new Set();
	}
	return false;
}

// A provider that replays scripted turns: one event list per provider.complete() call.
class ScriptedProvider implements LLMProvider {
	readonly type = "openai" as const;
	readonly model = "mock";
	private i = 0;
	constructor(private readonly turns: CompletionEvent[][]) {}
	async *complete(_req: CompletionRequest): AsyncGenerator<CompletionEvent> {
		const turn = this.turns[this.i++] ?? [{ type: "done", stopReason: "stop" }];
		for (const ev of turn) yield ev;
	}
	async completeSync(): Promise<string> { return ""; }
	async healthCheck(): Promise<boolean> { return true; }
	async listModels(): Promise<string[]> { return ["mock"]; }
}

const tc = (id: string): ToolCall => ({ id, name: "WebFetch", input: {} });
const text = (content: string): CompletionEvent => ({ type: "text", content });
const call = (id: string): CompletionEvent => ({ type: "tool_call", toolCall: tc(id) });
const thinking = (content: string): CompletionEvent => ({ type: "thinking", content });
const doneTool: CompletionEvent = { type: "done", stopReason: "tool_use" };
const doneStop: CompletionEvent = { type: "done", stopReason: "stop" };

async function drive(cwd: string, turns: CompletionEvent[][], toolResult = (id: string) => `r-${id}`): Promise<ConversationMessage[]> {
	const handle = createSession(cwd);
	const gen = runQuery({
		provider: new ScriptedProvider(turns),
		model: "mock",
		systemPrompt: "sys",
		maxTokens: 100,
		tools: [],
		executeTool: async (c: ToolCall) => ({ content: toolResult(c.id) }),
		messages: [{ type: "user", content: "go" }],
		session: { handle, cwd },
	});
	for await (const _ of gen) { /* drain */ }
	return readSession(handle.id, cwd);
}

async function main(): Promise<void> {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-qp-"));
	check(
		"git diff probe is asynchronous and safely returns null outside a repository",
		(await readGitDiffStat(cwd)) === null,
	);

	// ── 1. Two SEPARATE tool turns (the b9cffe9a shape) ─────────────────────────
	console.error("[1] two separate tool turns");
	{
		const disk = await drive(cwd, [
			[text("first"), call("A"), doneTool],
			[text("second"), call("B"), doneTool],
			[text("final"), doneStop],
		]);
		check("no orphan / out-of-order", !hasOrphan(disk));
		const types = disk.map((m) => m.type).join(",");
		check("each assistant precedes its tool_result", types === "user,assistant,tool_result,assistant,tool_result,assistant");
		// the precise pairing: A's assistant before A's result, same for B
		const idxAssistantA = disk.findIndex((m) => m.type === "assistant" && m.toolCalls?.some((t) => t.id === "A"));
		const idxResultA = disk.findIndex((m) => m.type === "tool_result" && m.toolCallId === "A");
		check("assistant[A] before tool_result A", idxAssistantA >= 0 && idxAssistantA < idxResultA);
	}

	// ── 3. Tool output containing credentials never reaches the transcript ───────
	console.error("[3] tool-result secret redaction");
	{
		const secret = `sk-${"X".repeat(24)}`;
		const disk = await drive(cwd, [
			[call("S"), doneTool],
			[text("done"), doneStop],
		], () => `credential=${secret}`);
		const stored = disk.find((m) => m.type === "tool_result")?.content ?? "";
		check("tool-result secrets are redacted before persistence", !stored.includes(secret) && stored.includes("[redacted: secret]"));
		check("tool results are marked as untrusted data", stored.includes("EXTERNAL UNTRUSTED CONTENT"));
	}

	// ── 4. Tool-call inputs and hidden thinking are sanitized on disk ───────────
	console.error("[4] assistant metadata secret redaction");
	{
		const secret = `sk-${"Y".repeat(24)}`;
		const secretCall: CompletionEvent = {
			type: "tool_call",
			toolCall: { id: "M", name: "WebFetch", input: { token: secret } },
		};
		const disk = await drive(cwd, [
			[thinking(`private ${secret}`), secretCall, doneTool],
			[text("done"), doneStop],
		]);
		const serialized = JSON.stringify(disk);
		check("tool-call inputs are redacted before persistence", !serialized.includes(secret));
		check("thinking secrets are redacted before persistence", !serialized.includes(secret));
	}

	// ── 2. Parallel tools in one turn ───────────────────────────────────────────
	console.error("[2] parallel tools, one turn");
	{
		const disk = await drive(cwd, [
			[text("par"), call("A"), call("B"), doneTool],
			[text("done"), doneStop],
		]);
		check("no orphan / out-of-order", !hasOrphan(disk));
		const asst = disk.find((m) => m.type === "assistant" && (m.toolCalls?.length ?? 0) === 2);
		check("single assistant carries both toolCalls", !!asst);
		const idxA = disk.findIndex((m) => m.type === "assistant" && (m.toolCalls?.length ?? 0) > 0);
		const idxR = disk.findIndex((m) => m.type === "tool_result");
		check("assistant precedes its tool_results", idxA < idxR);
	}

	// ── 5. Live event stream never exposes provider/tool-call secrets ───────────
	console.error("[5] live event secret redaction");
	{
		const secret = `sk-${"Z".repeat(24)}`;
		const provider = new ScriptedProvider([
			[
				thinking(`private ${secret}`),
				{ type: "tool_call", toolCall: { id: "L", name: "WebFetch", input: { token: secret } } },
				doneTool,
			],
			[text("done"), doneStop],
		]);
		const live: CompletionEvent[] = [];
		for await (const event of runQuery({
			provider,
			model: "mock",
			systemPrompt: "sys",
			maxTokens: 100,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "go" }],
		})) live.push(event as CompletionEvent);
		check("thinking secrets are redacted before live display", !JSON.stringify(live).includes(secret));
		const liveCall = live.find((event) => event.type === "tool_call")?.toolCall;
		check("live tool-call inputs retain a redacted marker", JSON.stringify(liveCall?.input).includes("[redacted: secret]"));
	}

	rmSync(projectDir(cwd, homedir()), { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });

	console.error(`\n${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

main();
