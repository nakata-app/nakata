import type { EngineEvent } from "../../agent/engine.ts";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Tracks write-family calls through their sealed result. A permission denial,
 * cancellation, or tool failure is an attempted mutation, not evidence that the
 * workspace actually changed, so it must never trigger the post-turn verifier. */
export class SuccessfulWriteTracker {
	private readonly pending = new Set<string>();
	private successful = false;

	observe(event: EngineEvent): void {
		if (
			event.type === "tool_call" &&
			event.toolCall &&
			WRITE_TOOLS.has(event.toolCall.name)
		) {
			this.pending.add(event.toolCall.id);
			return;
		}
		if (event.type !== "tool_result" || !event.toolResult) return;
		const id = event.toolResult.toolCallId;
		if (!this.pending.delete(id)) return;
		if (!event.toolResult.isError) this.successful = true;
	}

	get didWrite(): boolean {
		return this.successful;
	}
}
