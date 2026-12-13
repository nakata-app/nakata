import { randomUUID } from "node:crypto";
import { recordMemoryFeedback } from "../memory/mnemonics-feedback.ts";
import { writeTurnMemory } from "../memory/mnemonics-writeback.ts";
import { safeId, safeText } from "./bridge-validation.ts";

function checkedIds(ids: number[]): number[] {
	if (!Array.isArray(ids) || ids.length > 1000 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error("invalid peer memory ids");
	return [...new Set(ids)];
}

export type PeerTurnOutcome = "completed" | "failed" | "cancelled";

/** External peers have no native completion receipt authority: never promote prose to VERIFIED. */
export class PeerTurnMemory {
	private active?: { id: string; query: string; memoryIds: number[] };
	constructor(
		private readonly context: { cwd: string; sessionId: string; signal?: AbortSignal },
		private readonly memory = { write: writeTurnMemory, feedback: recordMemoryFeedback },
	) {}

	begin(query: string, ids: number[]): string {
		if (typeof query !== "string" || !query.trim() || query.length > 6000 || !safeText(query, true)) throw new Error("invalid peer query");
		const id = randomUUID();
		this.active = { id, query, memoryIds: checkedIds(ids) };
		return id;
	}

	attachMemory(turnId: string, ids: number[]): void {
		if (!this.active || this.active.id !== turnId) throw new Error("Unknown, superseded or completed peer turn");
		this.active.memoryIds = checkedIds(ids);
	}

	async complete(turnId: string, summary: string, outcome: PeerTurnOutcome) {
		if (typeof summary !== "string" || !summary.trim() || summary.length > 24000 || !safeText(summary, true)) throw new Error("PeerComplete requires a non-empty summary");
		if (!["completed", "failed", "cancelled"].includes(outcome)) throw new Error("Invalid peer outcome");
		const turn = this.active;
		if (!safeId(turnId) || !turn || turn.id !== turnId) throw new Error("Unknown, superseded or completed peer turn");
		// Consume before awaiting: simultaneous retries cannot write twice.
		this.active = undefined;
		const status = outcome === "failed" ? "FAILED" : "INCONCLUSIVE";
		const [writeback, feedback] = await Promise.all([
			this.memory.write({ ...this.context, userText: turn.query, assistantText: summary, outcome: status }),
			outcome === "failed"
				? this.memory.feedback({ ids: turn.memoryIds, success: false, signal: this.context.signal })
				: Promise.resolve(null),
		]);
		return { turnId, outcome: status, reportedOutcome: outcome, writeback, feedback };
	}
}
