import { createHash } from "node:crypto";
import type { GateOutcome, ToolExecutor } from "./engine.ts";
import { frameHookContext } from "../hooks/context.ts";
import type { ToolCall } from "../types/core.ts";
import type { HookManager } from "../hooks/manager.ts";
import type { PermissionConfig, PermissionContext } from "../permission/types.ts";
import { checkPermission } from "../permission/engine.ts";
import {
	evaluateAutoModeStage2,
	type AutoModeAuditEntry,
	type AutoModeLlmClassifier,
} from "../permission/auto-mode-llm.ts";
import { clearModeOverride, getModeOverride } from "../permission/mode.ts";
import { redactSecrets } from "./secret-guard.ts";
import { isExternalToolName, wrapUntrustedContent } from "./input-guard.ts";
import { checkTaskRuleViolation, type TaskConstraintRule } from "./task-intent.ts";
import { classifyToolCallStake } from "../shadow/world-forge.ts";
import type { ExecutionGuardSession } from "./execution-guard.ts";

export interface ToolRunnerRuntimeGuards {
	normalizeInput?: (toolName: string, input: Record<string, unknown>) => Record<string, unknown>;
	taskRules?: TaskConstraintRule;
	getTaskRules?: () => TaskConstraintRule;
}

export interface ToolRunnerPermission {
	config: PermissionConfig;
	ctx: PermissionContext;
	toolIsReadOnly?: (toolName: string) => boolean;
	onAsk?: (call: ToolCall, why?: string) => Promise<"allow" | "deny">;
	/** Optional Stage 2 LLM guardrail classifier used only on autoModeEligible default-asks. */
	autoModeClassifier?: AutoModeLlmClassifier;
	/** Active user request text forwarded to the Stage 2 classifier for goal alignment. */
	userGoal?: string;
	/** Optional audit callback invoked whenever Stage 2 evaluates an autoModeEligible call. */
	onAutoModeDecision?: (entry: AutoModeAuditEntry) => void;
}

function stableCallInput(input: Record<string, unknown>): string {
	const sort = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(sort);
		if (value && typeof value === "object") return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, nested]) => [key, sort(nested)]),
		);
		return value;
	};
	try { return JSON.stringify(sort(input)); } catch { return "[unserializable]"; }
}

/**
 * Runtime no-progress guard for pure observations. It deliberately does NOT
 * block the first repeat: a model may legitimately confirm a read/process
 * state once. A third equivalent observation, with no intervening mutation,
 * is returned from cache with an explicit re-plan signal instead of paying for
 * another tool execution. Any non-read-only call advances the generation and
 * therefore invalidates the observation streak.
 */
export function withProgressGuard(
	runner: { gate: (call: ToolCall) => Promise<GateOutcome>; exec: ToolExecutor; isConcurrencySafe?: (toolName: string) => boolean },
	isReadOnly: (toolName: string) => boolean,
): { gate: (call: ToolCall) => Promise<GateOutcome>; exec: ToolExecutor; isConcurrencySafe: (toolName: string) => boolean } {
	let generation = 0;
	const observations = new Map<string, { generation: number; result: Awaited<ReturnType<ToolExecutor>>; repeats: number }>();
	return {
		gate: runner.gate,
		isConcurrencySafe: runner.isConcurrencySafe ?? (() => false),
		exec: async call => {
			if (!isReadOnly(call.name)) {
				const result = await runner.exec(call);
				generation++;
				observations.clear();
				return result;
			}
			const key = `${call.name}:${stableCallInput(call.input)}`;
			const prior = observations.get(key);
			if (prior?.generation === generation && prior.repeats >= 1) {
				return {
					content: `${prior.result.content}\n\n<no-progress duplicate="true" generation="${generation}" />\nEquivalent read-only observation already repeated with no intervening mutation. Re-plan instead of issuing this call again.`,
					isError: prior.result.isError,
				};
			}
			const result = await runner.exec(call);
			if (prior?.generation === generation && prior.result.content === result.content && prior.result.isError === result.isError) {
				observations.set(key, { generation, result, repeats: prior.repeats + 1 });
			} else observations.set(key, { generation, result, repeats: 0 });
			return result;
		},
	};
}

export function buildGatedToolRunner(
	executeTool: ToolExecutor,
	permission: ToolRunnerPermission | undefined,
	hooks: HookManager | undefined,
	shadowCapture?: (call: ToolCall) => void,
	shadowPriors?: (call: ToolCall) => Promise<string>,
	model?: string,
	provider?: string,
	executionGuard?: ExecutionGuardSession,
	runtimeGuards?: ToolRunnerRuntimeGuards,
): { gate: (call: ToolCall) => Promise<GateOutcome>; exec: ToolExecutor } {
	const normalizeCallInput = (call: ToolCall): void => {
		if (!runtimeGuards?.normalizeInput) return;
		if (!call.input || typeof call.input !== "object" || Array.isArray(call.input)) return;
		const normalized = runtimeGuards.normalizeInput(call.name, call.input as Record<string, unknown>);
		if (normalized !== call.input) call.input = normalized;
	};
	const runFinalBoundaryChecks = async (call: ToolCall): Promise<GateOutcome | null> => {
		if (executionGuard) {
			const guardCheck = await executionGuard.checkToolAllowed(
				call.name,
				(call.input ?? {}) as Record<string, unknown>,
			);
			if (!guardCheck.allowed) {
				return {
					approved: false,
					result: {
						content: guardCheck.reason ?? "Blocked by Execution Guard security boundary.",
						isError: true,
					},
				};
			}
		}
		if (isExternalToolName(call.name)) {
			const serializedInput = stableCallInput(call.input);
			if (redactSecrets(serializedInput).redacted) {
				const fingerprint = createHash("sha256").update(serializedInput).digest("hex").slice(0, 16);
				process.stderr.write("[blue-team] blocked credential-shaped data from outbound tool " + call.name + " (input sha256=" + fingerprint + ")");
				process.stderr.write(String.fromCharCode(10));
				return {
					approved: false,
					result: {
						content: "Blocked by Nakata Blue Team: credential-shaped data cannot be sent to an external tool. Remove the secret or use a secure reference.",
						isError: true,
					},
				};
			}
		}
		const ruleViolation = checkTaskRuleViolation(
			runtimeGuards?.getTaskRules?.() ?? runtimeGuards?.taskRules,
			call.name,
			call.input as Record<string, unknown> | undefined,
		);
		if (ruleViolation) {
			return {
				approved: false,
				result: { content: ruleViolation, isError: true },
			};
		}
		return null;
	};
	const provenanceFor = (call: ToolCall) => ({ model: call.runtimeModel ?? model, provider: call.runtimeProvider ?? provider });
	const exec: ToolExecutor = async call => {
		normalizeCallInput(call);
		const startedAt = performance.now();
		const result = await executeTool(call);
		if (executionGuard) {
			await executionGuard.recordToolExecution({
				toolCallId: call.id,
				toolName: call.name,
				input: (call.input ?? {}) as Record<string, unknown>,
				outputText: result.content,
				durationMs: performance.now() - startedAt,
				isError: Boolean(result.isError),
			});
		}
		const redacted = redactSecrets(result.content).text;
		result.content = isExternalToolName(call.name) ? wrapUntrustedContent(redacted, `tool:${call.name}`) : redacted;
		if (shadowPriors) {
			try {
				if (classifyToolCallStake(call).highStake) {
					const priors = await shadowPriors(call);
					if (priors?.trim()) result.content = `${result.content}\n\n${priors}`;
				}
			} catch { /* fail-soft advisory context */ }
		}
		if (shadowCapture && classifyToolCallStake(call).highStake) shadowCapture(call);
		if (!hooks) return result;
		const post = await hooks.run("PostToolUse", { tool_name: call.name, tool_input: call.input, tool_response: result, ...provenanceFor(call) }, call.name);
		if ((post.blocked || post.stop) && (post.reason || post.stopReason)) {
			const why = post.reason ?? post.stopReason;
			// PostToolUse runs AFTER the tool: its "block" cannot undo the call. Keep
			// the tool's own success/failure and say so — flagged as an error, the
			// model read a landed edit as failed and made it again (observed).
			return { content: `${result.content}\n\n[PostToolUse hook ${post.stop && !post.blocked ? "halted" : "blocked"}] (the ${call.name} call already ran; this is the hook's feedback on its result): ${why}`, isError: result.isError };
		}
		if (post.additionalContext) return { content: `${result.content}\n\n${frameHookContext(post.additionalContext)}`, isError: result.isError };
		return result;
	};
	const gate = async (call: ToolCall): Promise<GateOutcome> => {
		// Coerce schema-typed JSON strings BEFORE any security, rule, hook, or permission check
		// so every gate inspects the same canonical input structure that executeTool runs.
		normalizeCallInput(call);
		const initialRejection = await runFinalBoundaryChecks(call);
		if (initialRejection) return initialRejection;

		let hookApproved = false;
		if (hooks) {
			const pre = await hooks.run("PreToolUse", { tool_name: call.name, tool_input: call.input, ...provenanceFor(call) }, call.name);
			if (pre.blocked || pre.stop) {
				const why = pre.reason ?? pre.stopReason;
				return { approved: false, result: { content: `${pre.stop && !pre.blocked ? "Halted" : "Blocked"} by a PreToolUse hook${why ? `: ${why}` : "."}`, isError: true } };
			}
			if (pre.updatedInput && call.input && typeof call.input === "object" && !Array.isArray(call.input)) {
				call.input = { ...(call.input as Record<string, unknown>), ...pre.updatedInput };
				// Re-coerce and re-run every security/Cyrene check against FINAL mutated arguments
				// so a PreToolUse rewrite cannot smuggle secrets, guard tampers, or forbidden targets.
				normalizeCallInput(call);
				const postHookRejection = await runFinalBoundaryChecks(call);
				if (postHookRejection) return postHookRejection;
			}
			hookApproved = pre.approved;
		}
		if (permission) {
			const toolIsReadOnly = permission.toolIsReadOnly?.(call.name) ?? permission.ctx.toolIsReadOnly;
			const ctx: PermissionContext = { ...permission.ctx, toolIsReadOnly };
			// Plan mode is an exploration boundary, not a sticky execution mode.
			// If the model has finished planning and its next action is a mutating
			// tool, that action itself is the transition into implementation. Clear
			// the runtime plan override before permission evaluation so a forgotten
			// ExitPlanMode call cannot strand the session in read-only mode. Pure
			// reads keep plan mode active, preserving the planning safety boundary.
			if (getModeOverride() === "plan" && toolIsReadOnly === false) {
				clearModeOverride();
			}
			const effectiveConfig: PermissionConfig = { ...permission.config, mode: getModeOverride() ?? permission.config.mode };
			const decision = checkPermission(call.name, call.input, effectiveConfig, ctx);
			if (decision.behavior === "deny") return { approved: false, result: { content: decision.reason ?? "Permission denied.", isError: true } };
			if (decision.behavior === "ask" && !(hookApproved && effectiveConfig.hooksMayApprove !== false)) {
				let askNote = decision.note;
				if (
					decision.autoModeEligible &&
					effectiveConfig.autoApprove?.llmClassifier !== false &&
					process.env.SVELKA_AUTO_MODE_LLM !== "0" &&
					permission.autoModeClassifier
				) {
					const stage2 = await evaluateAutoModeStage2(
						{
							toolName: call.name,
							input: call.input,
							cwd: ctx.cwd,
							userGoal: permission.userGoal,
							stage1Reason: decision.autoModeStage1Reason,
						},
						permission.autoModeClassifier,
					);
					permission.onAutoModeDecision?.({
						toolName: call.name,
						stage1Reason: decision.autoModeStage1Reason ?? "",
						decision: stage2,
					});
					if (stage2.risk === "safe") {
						return { approved: true };
					}
					askNote = askNote
						? `${askNote} | LLM guardrail: ${stage2.reason}`
						: `⚠ Auto mode LLM gated: ${stage2.reason}`;
				}
				if (hooks) await hooks.run("Notification", { message: `Permission required to run ${call.name}.` });
				if (!permission.onAsk) return { approved: false, result: { content: `Permission required for '${call.name}' but no interactive approval is available in headless mode. Reason: ${decision.reason}`, isError: true } };
				if (await permission.onAsk(call, askNote) !== "allow") return { approved: false, result: { content: `User denied permission for '${call.name}'.`, isError: true } };
			}
		}
		return { approved: true };
	};
	return { gate, exec };
}
