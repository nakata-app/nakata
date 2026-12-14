import type { ConversationMessage, ToolCall, ToolDefinition } from "../types/core.ts";

export interface ActionPolicyContext {
	messages: readonly ConversationMessage[];
	tools: readonly ToolDefinition[];
	turn: number;
}

export interface ActionPolicyDecision {
	action: string;
	input: Record<string, unknown>;
	confidence?: number;
}

export interface ActionPolicy {
	select(context: ActionPolicyContext): Promise<ActionPolicyDecision | null>;
}

export function resolveActionDecision(
	decision: ActionPolicyDecision | null,
	tools: readonly ToolDefinition[],
	turn: number,
): ToolCall | null {
	if (!decision) return null;
	if (!Number.isFinite(decision.confidence ?? 1) || (decision.confidence ?? 1) < 0 || (decision.confidence ?? 1) > 1) return null;
	const definition = tools.find((tool) => tool.name === decision.action);
	if (!definition) return null;
	return {
		id: `action-policy-${turn}-${decision.action}`,
		name: definition.name,
		input: decision.input,
	};
}


export interface ActionPolicyTelemetry {
	attempts: number;
	selected: number;
	fallbacks: number;
	invalid: number;
	latencyMs: number;
}

export function withActionPolicyTelemetry(
	policy: ActionPolicy,
	telemetry: ActionPolicyTelemetry,
): ActionPolicy {
	return {
		async select(context) {
			telemetry.attempts++;
			const started = performance.now();
			try {
				const decision = await policy.select(context);
				if (decision) telemetry.selected++;
				else telemetry.fallbacks++;
				return decision;
			} catch {
				telemetry.invalid++;
				telemetry.fallbacks++;
				return null;
			} finally {
				telemetry.latencyMs += Math.max(0, performance.now() - started);
			}
		},
	};
}


const SAFE_DIRECT_ACTIONS = new Set(["Read", "Glob", "Grep", "LS"]);

function latestUserText(messages: readonly ConversationMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.type === "user" && typeof message.content === "string") return message.content.trim();
	}
	return null;
}

/**
 * Conservative deterministic selector for explicit read-only commands.
 * It intentionally handles only a tiny grammar: ambiguity always falls back
 * to the normal reasoning model.
 */
export function createDeterministicReadPolicy(): ActionPolicy {
	return {
		async select(context) {
			if (context.turn !== 0) return null;
			const prompt = latestUserText(context.messages);
			if (!prompt || prompt.includes("\n")) return null;
			const match = /^(read|ls|glob|grep)\s+(.+)$/i.exec(prompt);
			if (!match) return null;
			const action = match[1]![0]!.toUpperCase() + match[1]!.slice(1).toLowerCase();
			if (!SAFE_DIRECT_ACTIONS.has(action) || !context.tools.some((tool) => tool.name === action)) return null;
			const value = match[2]!.trim();
			if (!value || value.length > 4096) return null;
			switch (action) {
				case "Read": return { action, input: { file_path: value }, confidence: 1 };
				case "LS": return { action, input: { path: value }, confidence: 1 };
				case "Glob": return { action, input: { pattern: value }, confidence: 1 };
				case "Grep": return { action, input: { pattern: value }, confidence: 1 };
				default: return null;
			}
		},
	};
}
