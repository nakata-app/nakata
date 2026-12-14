// Instruction Compiler — public surface.
//
// Converts natural iterative user communication into reliable, stateful
// coding-agent instructions. The CLI imports from here; internals stay private.

export type {
	TaskState, SemanticDelta, Attempt, VerificationState, Conflict,
	IterationType, Persistence, Provenance, Tagged, AttemptResult, TaskStatus,
} from "./types.ts";
export {
	newTaskState, newId, jsonMemoryProvider,
	type AgentMemoryProvider, type RawUserMessage,
} from "./state.ts";
export { HybridInterpreter, type InstructionInterpreter, type CompleteFn } from "./interpreter.ts";
export { reduce, reduceFirst, isNewTask } from "./reducer.ts";
export { compileInstruction, type CompiledInstruction, type CompileInput } from "./compiler.ts";
export {
	snapshotBefore, recordAttempt, resolveRevert, diffSnapshots, type RepoSnapshot,
} from "./execution.ts";
export { extractRepositoryRules, gatherRepositoryFacts } from "./repository-context.ts";
export { processUserMessage, type ProcessResult, type ProcessOptions } from "./orchestrator.ts";

import type { TaskState, SemanticDelta } from "./types.ts";

/** Human-readable dump of the current interpretation for `/instruction` debug
 *  mode (§30). Opt-in; never shown during normal conversational use (§29). */
export function explainInstruction(
	state: TaskState,
	delta: SemanticDelta,
	compiled: string,
): string {
	const active = (xs: { value: string; supersededBy?: string }[]) =>
		xs.filter((x) => x.supersededBy == null).map((x) => `  - ${x.value}`).join("\n") || "  (none)";
	return [
		`Task ${state.taskId} · v${state.version} · status ${state.status}`,
		`Goal:\n  ${state.goalPrimary || "(none)"}`,
		`Iteration types: ${delta.iterationTypes.join(", ") || "(none)"}`,
		`Persistent constraints:\n${active(state.constraints)}`,
		`Protected behavior:\n${active(state.protectedBehavior)}`,
		`Failed approaches:\n${active(state.failedApproaches)}`,
		delta.revertTarget ? `Revert target: ${delta.revertTarget.resolvedId ?? "last agent change"}` : "",
		`Attempts recorded: ${state.attempts.length}`,
		"",
		"Compiled execution instruction:",
		compiled,
	].filter(Boolean).join("\n");
}
