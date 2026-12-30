// Output redaction guards, greeting-ban filter draining, and dual-channel
// narrated activity stream state machine extracted from src/agent/query.ts.

import {
	GreetingQuestionFilter,
	greetingFilterWanted,
} from "../corrections/output-filter.ts";
import type {
	ActivityPhase,
	ActivitySegment,
	ProviderFailure,
	ToolCall,
} from "../types/core.ts";
import type { StreamingText } from "../utils/streaming-text.ts";
import {
	ACTIVITY_NARRATION_MAX_CHARS,
	activityImportance,
	activityPhaseForTool,
	sentenceIsComplete,
} from "./activity.ts";
import type { EngineEvent } from "./engine.ts";
import {
	providerFailureFriendly,
	REDACTION_MARK,
	redactPromptLeak,
	StreamGuard,
} from "./output-guard.ts";
import type { QueryTurnState } from "./query-finalize.ts";
import { redactSecrets } from "./secret-guard.ts";

export function toolCallPreviewArg(call: ToolCall): string | undefined {
	const input = call.input as Record<string, unknown>;
	if (typeof input.command === "string" && input.command.trim()) {
		return input.command;
	}
	for (const value of Object.values(input)) {
		if (typeof value === "string" && value.trim()) return value;
	}
	return undefined;
}

export interface QueryStreamGuard {
	guardPersisted: (text: string) => string;
	guardError: (message: string, failure?: ProviderFailure) => string;
	guardValue: (value: unknown) => unknown;
	guardedToolCalls: (calls: readonly ToolCall[]) => ToolCall[];
	drainGreetingFilter: () => string | null;
	persistedActivitySegments: () => { segments: ActivitySegment[] } | undefined;
	/** Process a streamed text chunk; returns any released earlier narration plus the mutated event content. */
	processTextChunk: (rawContent: string) => {
		released: EngineEvent | null;
		emittedContent: string;
	};
	/** Flush greeting filter & streamGuard tail before a tool call, then classify & narrate. */
	processToolCall: (call: ToolCall | undefined) => {
		prefixText: string | null;
		narration: EngineEvent | null;
		sanitizedCall: ToolCall | undefined;
	};
	markToolError: () => void;
	releaseActivityBufAsText: () => EngineEvent | null;
	clearNarrationBuffer: () => void;
	flushTurnGuardAndReset: () => string | null;
	resetTurnNarration: () => void;
}

interface GuardedSnapshot {
	prompt: string;
	keys: readonly string[];
	values: readonly unknown[];
}

const guardedValueCache = new WeakMap<object, GuardedSnapshot>();

function matchesSnapshot(record: Record<string, unknown>, snapshot: GuardedSnapshot): boolean {
	const { keys, values } = snapshot;
	const recordKeys = Object.keys(record);
	if (recordKeys.length !== keys.length) return false;
	for (let i = 0; i < keys.length; i++) {
		if (recordKeys[i] !== keys[i] || record[keys[i]!] !== values[i]) return false;
	}
	return true;
}

export function createQueryStreamGuard(deps: {
	guardedPrompt: string;
	renderedCorrectionContext: string;
	turn: QueryTurnState;
	accumulatedText: StreamingText;
}): QueryStreamGuard {
	const greetingFilter: GreetingQuestionFilter | null = greetingFilterWanted(
		deps.renderedCorrectionContext,
	)
		? new GreetingQuestionFilter()
		: null;

	const guardPersisted = (s: string): string =>
		redactSecrets(redactPromptLeak(s, deps.guardedPrompt).text).text;

	const guardError = (msg: string, failure?: ProviderFailure): string => {
		const guarded = guardPersisted(msg);
		if (!guarded.includes(REDACTION_MARK) || !failure) return guarded;
		const friendly = providerFailureFriendly(failure);
		return friendly ? `${guarded}\n${friendly}` : guarded;
	};

	const guardValue = (value: unknown): unknown => {
		if (typeof value === "string") return guardPersisted(value);
		if (value === null || typeof value !== "object") return value;
		if (Array.isArray(value)) {
			let copy: unknown[] | null = null;
			for (let i = 0; i < value.length; i++) {
				const item = value[i];
				const next = guardValue(item);
				if (next !== item) {
					if (!copy) copy = value.slice();
					copy[i] = next;
				}
			}
			return copy ?? value;
		}
		const record = value as Record<string, unknown>;
		const cached = guardedValueCache.get(value);
		if (cached && cached.prompt === deps.guardedPrompt && matchesSnapshot(record, cached)) {
			return value;
		}
		const keys = Object.keys(record);
		const values = new Array<unknown>(keys.length);
		let copy: Record<string, unknown> | null = null;
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i]!;
			const item = record[key];
			const next = guardValue(item);
			values[i] = next;
			if (next !== item) {
				if (!copy) copy = { ...record };
				copy[key] = next;
			}
		}
		const result = copy ?? value;
		guardedValueCache.set(result, { prompt: deps.guardedPrompt, keys, values });
		return result;
	};

	const guardedToolCalls = (calls: readonly ToolCall[]): ToolCall[] =>
		guardValue([...calls]) as ToolCall[];

	const drainGreetingFilter = (): string | null => {
		if (!greetingFilter) return null;
		const held = greetingFilter.flush();
		if (!held) return null;
		deps.accumulatedText.append(held);
		const cleared = redactSecrets(deps.turn.streamGuard.push(held)).text;
		return cleared || null;
	};

	let activityBuf = "";
	// Once prose exceeds ACTIVITY_NARRATION_MAX_CHARS and releases as normal answer
	// text, keep streaming directly until the next tool/turn boundary so sentence
	// tails never get reclassified mid-word as activity rows.
	let narrationLatch = false;
	let activityPhase: ActivityPhase | undefined;
	const activitySegments: ActivitySegment[] = [];

	const persistedActivitySegments = (): { segments: ActivitySegment[] } | undefined =>
		activitySegments.length > 0 ? { segments: [...activitySegments] } : undefined;

	const flushActivityNarration = (phase: ActivityPhase | undefined): EngineEvent | null => {
		const raw = activityBuf;
		if (!raw) return null;
		activityBuf = "";
		const message = guardPersisted(raw);
		const trimmed = message.trim();
		if (!trimmed) return null;
		if (!sentenceIsComplete(trimmed)) return { type: "text", content: message };
		const importance = activityImportance(raw);
		activitySegments.push({
			text: trimmed,
			start: Math.max(0, deps.accumulatedText.length - raw.length),
			end: deps.accumulatedText.length,
			...(phase ? { phase } : {}),
			importance,
		});
		return {
			type: "activity",
			activity: { phase, message: trimmed, importance },
		};
	};

	const releaseActivityBufAsText = (): EngineEvent | null => {
		const raw = activityBuf;
		if (!raw) return null;
		activityBuf = "";
		const cleared = redactSecrets(deps.turn.streamGuard.push(raw)).text;
		return cleared ? { type: "text", content: cleared } : null;
	};

	const processTextChunk = (
		rawContent: string,
	): { released: EngineEvent | null; emittedContent: string } => {
		let content = rawContent;
		if (greetingFilter) content = greetingFilter.push(content);
		if (!content) return { released: null, emittedContent: "" };
		deps.accumulatedText.append(content);
		if (narrationLatch) {
			return {
				released: null,
				emittedContent: redactSecrets(deps.turn.streamGuard.push(content)).text,
			};
		}
		if (activityBuf === "") {
			if (content.length <= ACTIVITY_NARRATION_MAX_CHARS) {
				activityBuf = content;
				return { released: null, emittedContent: "" };
			}
			return {
				released: null,
				emittedContent: redactSecrets(deps.turn.streamGuard.push(content)).text,
			};
		}
		if (activityBuf.length + content.length <= ACTIVITY_NARRATION_MAX_CHARS) {
			activityBuf += content;
			return { released: null, emittedContent: "" };
		}
		const released = releaseActivityBufAsText();
		narrationLatch = true;
		return {
			released,
			emittedContent: redactSecrets(deps.turn.streamGuard.push(content)).text,
		};
	};

	const processToolCall = (call: ToolCall | undefined) => {
		const heldText = drainGreetingFilter();
		const tail = redactSecrets(deps.turn.streamGuard.flush()).text;
		const before = (heldText ?? "") + tail;
		if (!call) {
			return { prefixText: before || null, narration: null, sanitizedCall: undefined };
		}
		const nextPhase = activityPhaseForTool(call.name, toolCallPreviewArg(call));
		if (nextPhase) activityPhase = nextPhase;
		const narration = flushActivityNarration(activityPhase);
		narrationLatch = false;
		const sanitizedCall = guardValue(call) as ToolCall;
		return {
			prefixText: before || null,
			narration,
			sanitizedCall,
		};
	};

	const clearNarrationBuffer = (): void => {
		activityBuf = "";
		narrationLatch = false;
	};

	const flushTurnGuardAndReset = (): string | null => {
		const tail = redactSecrets(deps.turn.streamGuard.flush()).text;
		deps.turn.streamGuard = new StreamGuard(deps.guardedPrompt);
		return tail || null;
	};

	const resetTurnNarration = (): void => {
		activityBuf = "";
		narrationLatch = false;
		activitySegments.length = 0;
		// Preserve `recovering` across turn boundaries after a failed tool result.
		activityPhase = activityPhase === "recovering" ? "recovering" : undefined;
	};

	return {
		guardPersisted,
		guardError,
		guardValue,
		guardedToolCalls,
		drainGreetingFilter,
		persistedActivitySegments,
		processTextChunk,
		processToolCall,
		markToolError: () => {
			activityPhase = "recovering";
		},
		releaseActivityBufAsText,
		clearNarrationBuffer,
		flushTurnGuardAndReset,
		resetTurnNarration,
	};
}
