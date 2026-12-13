#!/usr/bin/env bun

// Smoke test: the compaction trigger + Tier-2 trim (shouldCompact / estimateTokens
// / trimToolOutputs). smoke-findings covers the Tier-1 summary (`compact`); these
// pure gating functions were untested, a bug here means never compacting (context
// overflow) or always compacting (history loss). Deterministic, no provider.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compact, estimateTokens, shouldCompact, trimToolOutputs } from "../src/agent/compaction.ts";
import { compactAndPersist } from "../src/agent/query.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { appendMessage, createSession, readSession } from "../src/session/store.ts";
import type { ConversationMessage } from "../src/types/core.ts";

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

const user = (content: string): ConversationMessage => ({ type: "user", content });
const toolRes = (content: string): ConversationMessage =>
	({ type: "tool_result", toolCallId: "t1", toolName: "Read", content }) as ConversationMessage;

async function main(): Promise<void> {
	// ── estimateTokens ─────────────────────────────────────────────────────────
	check("estimateTokens of an empty list is 0", estimateTokens([]) === 0);
	check(
		"estimateTokens grows with content size",
		estimateTokens([user("x".repeat(4000))]) > estimateTokens([user("x")]),
	);

	// ── shouldCompact (threshold gate) ─────────────────────────────────────────
	check("shouldCompact is false well under the default threshold", shouldCompact([user("hello")]) === false);
	check("shouldCompact is true once tokens exceed the threshold", shouldCompact([user("hello world")], { thresholdTokens: 1 }) === true);
	check("shouldCompact is false for an empty conversation even at threshold 1", shouldCompact([], { thresholdTokens: 1 }) === false);

	// ── shouldCompact with a REAL token count (actualTokens) ───────────────────
	// The provider's real input-token count, when known, replaces the char estimate.
	check(
		"shouldCompact: a real count above the threshold triggers even on tiny text",
		shouldCompact([user("hi")], { thresholdTokens: 100, actualTokens: 500 }) === true,
	);
	check(
		"shouldCompact: a small real count keeps a char-heavy history uncompacted (no early shed)",
		shouldCompact([user("x".repeat(100_000))], { thresholdTokens: 1000, actualTokens: 200 }) === false,
	);
	check(
		"shouldCompact: actualTokens=0 falls back to the char estimate",
		shouldCompact([user("x".repeat(100_000))], { thresholdTokens: 1000, actualTokens: 0 }) === true,
	);
	check(
		"shouldCompact: no actualTokens still uses the estimate (back-compat)",
		shouldCompact([user("x".repeat(100_000))], { thresholdTokens: 1000 }) === true,
	);
	// Exact-threshold boundary: the gate is strict `>`, so a conversation whose
	// estimate EXACTLY equals the threshold must NOT compact (it fires only once
	// it exceeds). The cases above bracket the threshold but never sit on it; a
	// regression to `>=` would flip this. Derive the threshold from the estimate
	// so the assertion tracks the `>` semantics regardless of the chars/token ratio.
	{
		const exact = [user("hello world")];
		const t = estimateTokens(exact);
		check("shouldCompact is false when the estimate equals the threshold (strict >)", shouldCompact(exact, { thresholdTokens: t }) === false);
		check("shouldCompact is true one token below that threshold", shouldCompact(exact, { thresholdTokens: t - 1 }) === true);
	}

	// ── trimToolOutputs (Tier-2, no model) ─────────────────────────────────────
	{
		const big = `HEAD${"x".repeat(500)}TAIL`;
		const out = trimToolOutputs([toolRes(big)], 100);
		const c = out[0]?.content ?? "";
		check("trimToolOutputs truncates an oversized tool_result", c.length < big.length && c.includes("[truncated"));
		check("trimToolOutputs keeps the head and tail", c.includes("HEAD") && c.includes("TAIL"));
	}
	{
		const small = "short output";
		const out = trimToolOutputs([toolRes(small)], 100);
		check("trimToolOutputs leaves a small tool_result unchanged", out[0]?.content === small);
	}
	{
		// Only tool_result is trimmed, a large user message is untouched.
		const bigUser = "u".repeat(500);
		const out = trimToolOutputs([user(bigUser)], 100);
		check("trimToolOutputs does NOT touch non-tool_result messages", out[0]?.content === bigUser);
	}

	// ── compactAndPersist: persists compaction to disk when over threshold ──────
	// This is what bounds a headless --continue/--resume session's on-disk JSONL.
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-cap-"));
		const session = createSession(dir, dir);
		const path = session.path;
		try {
			const prior: ConversationMessage[] = [
				user("FIRST_TASK_KEEPME"),
				...Array.from({ length: 8 }, (_, i) => toolRes(`${"x".repeat(2000)} #${i}`)),
			];
			// appendMessage is now async; use sync write for test setup.
			for (const message of prior) appendMessage(session, message);
			const persisted = readSession(session.id, dir, dir);
			const before = readFileSync(path, "utf8");
			const mock = {
				completeSync: async () => "<summary>compacted history</summary>",
			} as unknown as LLMProvider;
			const res = await compactAndPersist(persisted, mock, "m", { path }, { thresholdTokens: 1 });
			check("compactAndPersist reports compacted when over threshold", res.compacted === true);
			check("compactAndPersist returns a shorter message list", res.messages.length < prior.length);
			check(
				"compactAndPersist rewrote the on-disk session smaller",
				readFileSync(path, "utf8").length < before.length,
			);
			check(
				"compactAndPersist preserves the first user task verbatim",
				res.messages.some((m) => m.content.includes("FIRST_TASK_KEEPME")),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// ── compactAndPersist: no-op under threshold (no model call, file untouched) ─
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-cap2-"));
		const session = createSession(dir, dir);
		const path = session.path;
		try {
			const prior: ConversationMessage[] = [user("small")];
			const _ts2 = new Date().toISOString();
			writeFileSync(path, `${prior.map((m) => JSON.stringify({ ...m, timestamp: _ts2 })).join("\n")}\n`, "utf8");
			const before = readFileSync(path, "utf8");
			const mock = {
				completeSync: async () => {
					throw new Error("must not be called under threshold");
				},
			} as unknown as LLMProvider;
			const res = await compactAndPersist(prior, mock, "m", { path });
			check("compactAndPersist is a no-op under threshold", res.compacted === false && res.messages === prior);
			check("compactAndPersist leaves the file unchanged under threshold", readFileSync(path, "utf8") === before);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// ── compactAndPersist: graceful when the summary call fails (e.g. 402) ──────
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-cap3-"));
		const session = createSession(dir, dir);
		const path = session.path;
		try {
			const prior: ConversationMessage[] = [
				user("FIRST"),
				...Array.from({ length: 8 }, (_, i) => toolRes("y".repeat(2000) + i)),
			];
			const _ts3 = new Date().toISOString();
			writeFileSync(path, `${prior.map((m) => JSON.stringify({ ...m, timestamp: _ts3 })).join("\n")}\n`, "utf8");
			const before = readFileSync(path, "utf8");
			const mock = {
				completeSync: async () => {
					throw new Error("402 insufficient balance");
				},
			} as unknown as LLMProvider;
			const res = await compactAndPersist(prior, mock, "m", { path }, { thresholdTokens: 1 });
			check(
				"compactAndPersist degrades gracefully when the summary call fails",
				res.compacted === false && res.messages === prior,
			);
			check(
				"compactAndPersist does NOT rewrite the session on a failed summary",
				readFileSync(path, "utf8") === before,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// ── compact() must NOT orphan tool_results at the split boundary ────────────
	// A long turn (especially with A1 parallel tools) makes ONE assistant message
	// carry many tool_calls + their tool_results. If the fixed keepRecent boundary
	// slices through that group, the owning assistant lands in the OLD slice and is
	// replaced by the summary, orphaning the tool_results left in RECENT. The
	// OpenAI wire rejects an orphan ('tool' must follow an assistant with
	// tool_calls; openai.ts toOpenAIMessages maps 1:1 with no guard), so the next
	// turn 400s. compact() must snap the boundary back onto the owning assistant.
	{
		const tcAssistant: ConversationMessage = {
			type: "assistant",
			content: "",
			toolCalls: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, name: "Read", input: {} })),
		};
		const msgs: ConversationMessage[] = [
			user("real task, summarize me"),
			user("second old turn so summarization still fires"),
			tcAssistant,
			...Array.from({ length: 8 }, (_, i): ConversationMessage =>
				({ type: "tool_result", toolCallId: `c${i}`, toolName: "Read", content: "out" }) as ConversationMessage),
			{ type: "assistant", content: "done" },
		];
		const mock = { completeSync: async () => "<summary>old stuff</summary>" } as unknown as LLMProvider;
		const out = await compact(msgs, mock, "m", { thresholdTokens: 1 });
		// Wire validity: every tool_result is preceded (skipping sibling tool_results)
		// by an assistant whose toolCalls own its toolCallId.
		const wireValid = ((): boolean => {
			for (let i = 0; i < out.length; i++) {
				const m = out[i];
				if (m.type !== "tool_result") continue;
				let j = i - 1;
				while (j >= 0 && out[j].type === "tool_result") j--;
				const owner = j >= 0 ? out[j] : undefined;
				if (!owner || owner.type !== "assistant") return false;
				if (!(owner.toolCalls ?? []).some((tc) => tc.id === m.toolCallId)) return false;
			}
			return true;
		})();
		check("compact() does not orphan tool_results at the split boundary (wire-valid)", wireValid);
		check(
			"compact() still summarized (boundary snap did not disable Tier-1)",
			out.some((m) => m.type === "system" && m.content.includes("Summary")),
		);
	}

	console.error(`\nsmoke-compaction: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
