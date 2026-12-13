// Regression guard for the REVIEW-FINDINGS fixes (queue #7). No network: a
// localhost search backend is rejected by the SSRF guard before any fetch; the
// retry/compaction tests use in-memory fake providers; notebook delete uses a
// temp file. (grep globToRegex is covered by an inline check during the fix.)

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { compact, estimateTokens, shouldCompact, trimToolOutputs } from "../src/agent/compaction.ts";
import { withRetry } from "../src/agent/retry.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { appendMessage, rewriteSession } from "../src/session/store.ts";
import { notebookEditTool } from "../src/tools/notebook-edit.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { webSearchTool } from "../src/tools/web-search.ts";
import type {
	CompletionEvent,
	CompletionRequest,
	ConversationMessage,
} from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const baseCtx = (cwd: string, env: Record<string, string> = {}): ToolContext => ({
	cwd,
	env,
	readFileState: new Map(),
});

async function main(): Promise<void> {
	// ── 1. retry.ts: a provider stream with zero events surfaces an error ───────
	console.error("[1] retry zero-events");
	{
		let attempts = 0;
		class EmptyProvider implements LLMProvider {
			readonly type = "deepseek" as const;
			readonly model = "x";
			// eslint-disable-next-line require-yield
			async *complete(_req: CompletionRequest): AsyncGenerator<CompletionEvent> {
				attempts++;
				return; // yields nothing
			}
			async completeSync(): Promise<string> {
				return "";
			}
			async healthCheck(): Promise<boolean> {
				return true;
			}
			async listModels(): Promise<string[]> {
				return [];
			}
		}
		const p = withRetry(new EmptyProvider());
		const events: CompletionEvent[] = [];
		for await (const ev of p.complete({
			model: "x",
			systemPrompt: "",
			messages: [],
			tools: [],
			maxTokens: 10,
		})) {
			if (ev.type !== "retry_wait") events.push(ev);
		}
		check("empty stream → exactly one terminal/content event", events.length === 1);
		check("empty stream is retried before surfacing", attempts === 4);
		check(
			"exhausted empty stream is a non-retryable error",
			events[0]?.type === "error" &&
				events[0]?.retryable === false &&
				(events[0]?.error ?? "").includes("no events"),
		);
	}

	// ── 2. web-search.ts: SVELKA_SEARCH_URL pointing at loopback is blocked ─────
	console.error("[2] web-search SSRF guard");
	{
		const ctx = baseCtx("/", { SVELKA_SEARCH_URL: "http://127.0.0.1:9/x" });
		const out = await webSearchTool.execute({ query: "hi" }, ctx);
		check("loopback backend → isError", out.isError === true);
		check("error explains the host is blocked", out.content.includes("blocked"));
		// A malformed override URL is rejected too (not thrown).
		const ctx2 = baseCtx("/", { SVELKA_SEARCH_URL: "not a url" });
		const out2 = await webSearchTool.execute({ query: "hi" }, ctx2);
		check("malformed override → isError", out2.isError === true);
	}

	// ── 3. compaction.ts: preserveFirstUserMessage keeps the first task verbatim ─
	console.error("[3] compaction preserveFirstUserMessage");
	{
		let summaryInput: ConversationMessage[] = [];
		let summaryCalls = 0;
		class StubProvider implements LLMProvider {
			readonly type = "deepseek" as const;
			readonly model = "x";
			async *complete(): AsyncGenerator<CompletionEvent> {
				return;
			}
			async completeSync(req: CompletionRequest): Promise<string> {
				summaryCalls++;
				summaryInput = req.messages;
				return "<summary>condensed</summary>";
			}
			async healthCheck(): Promise<boolean> {
				return true;
			}
			async listModels(): Promise<string[]> {
				return [];
			}
		}
		const provider = new StubProvider();
		const msgs: ConversationMessage[] = [
			{ type: "user", content: "FIRST-TASK" },
			{ type: "assistant", content: "a" },
			{ type: "assistant", content: "b" },
			{ type: "assistant", content: "c" },
			{ type: "assistant", content: "d" },
			{ type: "assistant", content: "e" },
		];
		const out = await compact(msgs, provider, "x", { keepRecent: 2 });
		check("first message preserved verbatim at head", out[0]?.type === "user" && out[0]?.content === "FIRST-TASK");
		check("second entry is the summary system message", out[1]?.type === "system");
		check(
			"first task EXCLUDED from summariser input",
			!summaryInput.some((m) => m.content === "FIRST-TASK"),
		);

		// Skip-summary path: holding out the only old message leaves nothing to
		// summarise → no model call.
		summaryCalls = 0;
		const msgs2: ConversationMessage[] = [
			{ type: "user", content: "ONLY-TASK" },
			{ type: "assistant", content: "x" },
			{ type: "assistant", content: "y" },
		];
		const out2 = await compact(msgs2, provider, "x", { keepRecent: 2 });
		check("skip-summary path makes no model call", summaryCalls === 0);
		check("preserved message still leads the result", out2[0]?.content === "ONLY-TASK");
	}

	// ── 3b. compaction.ts: Tier-2 trim, the tool-call-group split guard, summary ─
	// formatting, and the error paths. Section 3 only drove preserveFirstUserMessage;
	// the rest of the exported surface (trimToolOutputs/shouldCompact/estimateTokens)
	// plus the orphan-prevention split guard and the throw paths were uncovered, and
	// this module is correctness-critical (a wrong split orphans a tool_result and the
	// OpenAI wire rejects it; a silent context loss is invisible until inference fails).
	console.error("[3b] compaction trim/split/format/errors");
	{
		// Tier-2 trimToolOutputs: an oversized tool_result keeps a head+tail excerpt
		// with a truncation marker; an under-limit one and a non-tool_result pass through.
		const big = "X".repeat(5000);
		const trimmed = trimToolOutputs(
			[{ type: "tool_result", toolName: "Read", content: big, toolCallId: "c1" } as ConversationMessage],
			2000,
		);
		const tc = trimmed[0]!.content;
		// 55f6f203 satır-sınırı hizalaması: marker kendi satırında ve yarılar
		// floor'landığı için toplam uzunluk tam maxChars değil maxChars-1 olur
		// (newline'sız içerikte 987+24+1+987=1999 ≤ 2000 budget). Sözleşme
		// "≤ budget", tam eşitlik değil.
		check("trimToolOutputs truncates oversized content with a head+tail marker", tc.includes("…[truncated 3000 chars]…") && tc.length <= 2000 && tc.startsWith("X") && tc.endsWith("X"));
		const short = trimToolOutputs([{ type: "tool_result", toolName: "Read", content: "tiny", toolCallId: "c1" } as ConversationMessage], 2000);
		check("trimToolOutputs leaves under-limit content unchanged", short[0]!.content === "tiny");
		const nonTr = trimToolOutputs([{ type: "user", content: "X".repeat(5000) } as ConversationMessage], 2000);
		check("trimToolOutputs passes a non-tool_result through untouched", nonTr[0]!.content.length === 5000);

		// The split guard: when the RECENT boundary would land on a tool_result, it
		// advances forward so the whole assistant+tool_result group stays in OLD and
		// RECENT never begins with an orphaned tool message.
		const tcMsgs: ConversationMessage[] = [
			{ type: "user", content: "u0" },
			{ type: "assistant", content: "a1", toolCalls: [{ id: "t1", name: "Read", input: {} }] } as ConversationMessage,
			{ type: "tool_result", toolName: "Read", content: "r1", toolCallId: "t1" } as ConversationMessage,
			{ type: "assistant", content: "a2", toolCalls: [{ id: "t2", name: "Read", input: {} }] } as ConversationMessage,
			{ type: "tool_result", toolName: "Read", content: "r2", toolCallId: "t2" } as ConversationMessage,
			{ type: "assistant", content: "a3-final" },
		];
		let splitInput: ConversationMessage[] = [];
		class SpyProvider implements LLMProvider {
			readonly type = "deepseek" as const;
			readonly model = "x";
			async *complete(): AsyncGenerator<CompletionEvent> { return; }
			async completeSync(req: CompletionRequest): Promise<string> { splitInput = req.messages; return "SUM"; }
			async healthCheck(): Promise<boolean> { return true; }
			async listModels(): Promise<string[]> { return []; }
		}
		const split = await compact(tcMsgs, new SpyProvider(), "x", { keepRecent: 2, preserveFirstUserMessage: false });
		const recent = split.slice(1); // drop the leading summary system message
		check("the split guard keeps RECENT from starting with an orphaned tool_result", recent[0]?.type !== "tool_result" && recent[0]?.content === "a3-final");
		check("the advanced-over tool_result is summarised in OLD (not dropped)", splitInput.some((m) => m.content === "r2"));

		// formatSummary (via compact output): the <analysis> drafting block is stripped
		// and <summary>…</summary> is unwrapped to a "Summary:" prefix.
		class FmtProvider implements LLMProvider {
			readonly type = "deepseek" as const;
			readonly model = "x";
			async *complete(): AsyncGenerator<CompletionEvent> { return; }
			async completeSync(): Promise<string> { return "<analysis>secret drafting</analysis><summary>THE GIST</summary>"; }
			async healthCheck(): Promise<boolean> { return true; }
			async listModels(): Promise<string[]> { return []; }
		}
		const fmt = await compact(
			[{ type: "user", content: "FIRST" }, { type: "assistant", content: "a" }, { type: "assistant", content: "b" }],
			new FmtProvider(), "x", { keepRecent: 1, preserveFirstUserMessage: false },
		);
		const sys = fmt.find((m) => m.type === "system");
		check("formatSummary strips <analysis> and unwraps <summary> to a Summary: prefix", sys?.content === "[Earlier conversation summary]\nSummary:\nTHE GIST");

		// Error paths: an empty summary and a failed summary call both throw (the caller
		// falls back to trim-only), never silently replacing history with nothing.
		class EmptyProvider implements LLMProvider {
			readonly type = "deepseek" as const;
			readonly model = "x";
			async *complete(): AsyncGenerator<CompletionEvent> { return; }
			async completeSync(): Promise<string> { return "   "; }
			async healthCheck(): Promise<boolean> { return true; }
			async listModels(): Promise<string[]> { return []; }
		}
		class FailProvider implements LLMProvider {
			readonly type = "deepseek" as const;
			readonly model = "x";
			async *complete(): AsyncGenerator<CompletionEvent> { return; }
			async completeSync(): Promise<string> { throw new Error("upstream 500"); }
			async healthCheck(): Promise<boolean> { return true; }
			async listModels(): Promise<string[]> { return []; }
		}
		const three: ConversationMessage[] = [
			{ type: "user", content: "FIRST" }, { type: "assistant", content: "a" }, { type: "assistant", content: "b" },
		];
		let emptyThrew = false;
		try { await compact(three, new EmptyProvider(), "x", { keepRecent: 1, preserveFirstUserMessage: false }); }
		catch (e) { emptyThrew = e instanceof Error && e.message.includes("empty text"); }
		check("compact throws on an empty summary (never replaces history with nothing)", emptyThrew);
		let failThrew = false;
		try { await compact(three, new FailProvider(), "x", { keepRecent: 1, preserveFirstUserMessage: false }); }
		catch (e) { failThrew = e instanceof Error && e.message.includes("Compaction summary call failed"); }
		check("compact wraps a failed summary call in a clear error (caller can fall back)", failThrew);

		// shouldCompact / estimateTokens (exported, both untested): the fallback
		// estimate counts content + assistant thinking + tool-call JSON; shouldCompact
		// compares either the known real context count or the estimate against the threshold.
		const rich: ConversationMessage = { type: "assistant", content: "abcd", thinking: "efgh", toolCalls: [{ id: "t", name: "Read", input: {} }] } as ConversationMessage;
		const richTokens = estimateTokens([rich]);
		check("estimateTokens counts content + thinking + tool-call JSON (not content alone)", richTokens > Math.ceil(4 / 4));
		check("shouldCompact is false under and true over the threshold", shouldCompact([{ type: "user", content: "x" }], { thresholdTokens: 1000 }) === false && shouldCompact([{ type: "user", content: "X".repeat(8000) }], { thresholdTokens: 1000 }) === true);
	}

	// ── 4. notebook-edit.ts: delete works without new_source ────────────────────
	console.error("[4] notebook-edit delete without new_source");
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-nb-"));
		try {
			const nb = join(dir, "n.ipynb");
			const notebook = {
				cells: [
					{ cell_type: "code", id: "c1", source: "print(1)", execution_count: null, outputs: [] },
				],
				metadata: {},
				nbformat: 4,
				nbformat_minor: 5,
			};
			const text = JSON.stringify(notebook);
			writeFileSync(nb, text, "utf8");
			const ctx = baseCtx(dir);
			// Satisfy read-before-edit; a far-future timestamp avoids the staleness branch.
			ctx.readFileState.set(normalize(nb), { content: text, timestamp: 9_999_999_999_999 });
			void statSync(nb); // touch (mtime is read inside the tool)
			const out = await notebookEditTool.execute(
				{ notebook_path: nb, cell_id: "c1", edit_mode: "delete" },
				ctx,
			);
			check("delete without new_source succeeds", out.isError !== true && out.content.includes("Deleted cell"));
			const after = JSON.parse(readFileSync(nb, "utf8")) as { cells: unknown[] };
			check("cell actually removed", after.cells.length === 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// ── 5. session/store.ts: rewriteSession OVERWRITES (compaction persistence) ─
	console.error("[5] rewriteSession");
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-rw-"));
		try {
			const handle = { path: join(dir, "s.jsonl") };
			appendMessage(handle, { type: "user", content: "OLD-1" });
			appendMessage(handle, { type: "user", content: "OLD-2" });
			rewriteSession(handle, [{ type: "user", content: "NEW-ONLY" }]);
			const lines = readFileSync(handle.path, "utf8").trim().split("\n").filter(Boolean);
			check("rewriteSession overwrites (not appends)", lines.length === 1);
			const obj = JSON.parse(lines[0] ?? "{}") as { type?: string; content?: string; timestamp?: string };
			check("rewriteSession writes the new content + timestamp", obj.content === "NEW-ONLY" && obj.type === "user" && typeof obj.timestamp === "string");
			// Compacting to nothing must leave a genuinely empty file, not a stray
			// blank line, so a later readSession sees zero messages cleanly.
			rewriteSession(handle, []);
			check("rewriteSession with no messages writes an empty file (not a blank line)", readFileSync(handle.path, "utf8") === "");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	console.error(`\nsmoke-findings: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-findings crashed:", e);
	process.exit(1);
});
