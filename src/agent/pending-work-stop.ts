// Keeps the agent driving while the plan still has open items.
//
// The Stop-hook path in turn-finalize is the only place that can resume sampling
// after the model has ended a turn, so an unfinished queue must speak there.
// Otherwise the agent reports progress and waits for another "devam".
import { getTodos } from "../tools/todo-write.ts";

export type StopOutcome = {
	blocked: boolean;
	stop: boolean;
	reason?: string;
	stopReason?: string;
	additionalContext?: string;
};

export type PlannedItem = { content: string; status: string };

const DONE = "completed";

/** Reason to keep sampling while plan items remain open, or null when the queue is clear. */
export function pendingWorkReason(items: readonly PlannedItem[] = getTodos()): string | null {
	const open = items.filter((item) => item.status !== DONE);
	const first = open[0];
	if (!first) return null;
	const label = first.content.trim() || "(untitled item)";
	return `Queued work remains: ${open.length} open plan item(s). Continue with "${label}" now; do not ask for confirmation or permission.`;
}

/**
 * Join several internal reasons into one stop reason, or null when none apply.
 * The stop hook can only carry one string, and dropping a reason silently is how
 * a guard stops guarding.
 */
export function combineReasons(...reasons: (string | null | undefined)[]): string | null {
	const kept = reasons.filter((reason): reason is string => Boolean(reason));
	return kept.length > 0 ? kept.join(" ") : null;
}

/**
 * Merge the queue check with a user Stop hook. An explicit user stop always
 * wins; a user block only keeps its corrective context, because the queue
 * reason is what the model has to act on.
 */
export function composeStopOutcome(internalReason: string | null, user?: StopOutcome): StopOutcome {
	if (user?.stop) return user;
	if (!internalReason) return user ?? { blocked: false, stop: false };
	return {
		blocked: true,
		stop: false,
		reason: internalReason,
		...(user?.additionalContext ? { additionalContext: user.additionalContext } : {}),
		...(user?.stopReason ? { stopReason: user.stopReason } : {}),
	};
}
