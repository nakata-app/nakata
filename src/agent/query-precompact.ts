// Pre-run compaction for runQuery (Step 1): fit the history into the context
// budget and summarise it when it crosses the threshold. Split out of runQuery;
// a failure is returned instead of yielded so the generator emits it in place.
import type { ConversationMessage } from "../types/core.ts";
import { notifyCompaction } from "../provider/cache-guard.ts";
import { matchCustomProvider } from "../provider/custom-providers.ts";
import { smallFastModel } from "../provider/index.ts";
import { loadPreviousSummary, savePreviousSummary } from "../session/summary.ts";
import { compact, fitContextBudget, shouldCompact } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import { learnedContextWindow } from "./context-window.ts";
import type { QueryOptions } from "./query.ts";
import { syncTaskRuleArchive } from "./task-intent.ts";
import { loadTaskState, saveWorkState } from "./workstate.ts";

export type PrecompactResult =
	| { ok: true; messages: ConversationMessage[] }
	| { ok: false; error: string };

export async function precompactMessages(
	opts: Pick<QueryOptions, "compact" | "hooks" | "model" | "provider" | "session" | "signal">,
	initial: ConversationMessage[],
): Promise<PrecompactResult> {
	let messages = initial;
	if (opts.compact?.enabled) {
		const thresholdTokens = opts.compact.thresholdTokens;
		// Bound summary input without splitting tool groups or losing user intent.
		const envWindow = Number(
			process.env.NAKATA_CONTEXT_WINDOW_TOKENS ?? process.env.SVELKA_CONTEXT_WINDOW_TOKENS,
		);
		const configuredMaxCtx =
			(Number.isFinite(envWindow) && envWindow > 0 ? envWindow : undefined) ??
			matchCustomProvider(opts.model)?.config.contextWindow ??
			150_000;
		const MAX_CTX = Math.min(
			configuredMaxCtx,
			learnedContextWindow(opts.model) ?? Infinity,
		);
		const known = opts.compact.knownContextTokens;
		if (known === undefined || known > MAX_CTX) {
			try {
				const fitted = fitContextBudget(messages, MAX_CTX);
				messages = fitted.messages;
				if (fitted.changed) notifyCompaction(opts.model);
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		}
		if (
			shouldCompact(messages, {
				thresholdTokens,
				model: opts.model,
				actualTokens: opts.compact.knownContextTokens,
			})
		) {
			let customInstructions: string | undefined;
			if (opts.hooks) {
				const hook = await opts.hooks.run("PreCompact", { trigger: "auto" });
				customInstructions = hook.additionalContext;
			}
			try {
				const syncedRules = opts.session
					? syncTaskRuleArchive(messages, {
							cwd: opts.session.cwd,
							sessionId: opts.session.handle.id,
						}).snapshot()
					: undefined;
				// Use anchored summary if session handle available
				if (opts.session) {
					const prevSummary = loadPreviousSummary(opts.session.handle.path);
					const workState = loadTaskState(opts.session.cwd, opts.session.handle.id);
					const {
						messages: compacted,
						summary,
						workStateUpdate,
					} = await compactAnchored(
						messages,
						opts.provider,
						smallFastModel(opts.model),
						{
							signal: opts.signal,
							keepRecent: opts.compact.keepRecent,
							customInstructions,
							previousSummary: prevSummary,
							workState,
							taskRules: syncedRules,
						},
					);
					opts.signal?.throwIfAborted();
					if (summary) savePreviousSummary(opts.session.handle.path, summary);
					if (workStateUpdate) {
						try {
							saveWorkState(opts.session.cwd, workStateUpdate, opts.session.handle.id);
						} catch {
							/* best-effort; session history is the source of truth */
						}
					}
					messages = compacted;
				} else {
					messages = await compact(messages, opts.provider, opts.model, {
						signal: opts.signal,
						thresholdTokens,
						keepRecent: opts.compact.keepRecent,
						customInstructions,
						taskRules: syncedRules,
					});
				}
				notifyCompaction(opts.model);
			} catch (err) {
				opts.signal?.throwIfAborted();
				// Keep fitting history intact when the summary provider is unavailable.
				// If trimming is needed, only whole older groups may be evicted.
				const errMsg =
					err instanceof Error ? err.message : String(err);
				const diagnostic: ConversationMessage = {
					type: "system",
					content:
						`[SYSTEM: compaction failed (${errMsg.slice(0, 120)}); retaining available history within the context budget]`,
				};
				try {
					const fitted = fitContextBudget([...messages, diagnostic], MAX_CTX);
					messages = fitted.messages;
					if (fitted.changed) notifyCompaction(opts.model);
				} catch (error) {
					return { ok: false, error: error instanceof Error ? error.message : String(error) };
				}
			}
		}
	}
	return { ok: true, messages };
}
