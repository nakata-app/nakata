// Which model "Retry with X" offers after a provider error, and which
// providers to avoid because they just failed.
import { errorKind } from "./tool-feed.js";

/** How long a provider stays out of the running after `errorText`:
 *  for the rest of the app session on a credit or key problem, two minutes
 *  when it was overloaded, 0 (no change) for anything else. */
export function downFor(errorText) {
	const kind = errorKind(errorText);
	if (kind === "credit" || kind === "auth") return Number.POSITIVE_INFINITY;
	if (kind === "busy") return 120_000;
	return 0;
}

/** Record a run's outcome on `downUntil` (provider -> timestamp). A success
 *  (errorText === null) clears the provider. */
export function noteOutcome(downUntil, provider, errorText, now = Date.now()) {
	if (!provider) return downUntil;
	const next = new Map(downUntil);
	if (errorText === null) {
		next.delete(provider);
		return next;
	}
	const ms = downFor(errorText);
	if (ms > 0) next.set(provider, now + ms);
	return next;
}

/** First candidate on a different provider than `current` that is available
 *  and has not just failed; null when there is none (then only "Choose model…"). */
export function pickAlternate({ current, candidates, available, providerOf, downUntil, now = Date.now() }) {
	const mine = providerOf(current);
	return (
		candidates.find(
			(m) => m && m !== current && available.includes(m) && providerOf(m) !== mine && !((downUntil.get(providerOf(m)) ?? 0) > now),
		) ?? null
	);
}

/** What the provider badge says while a provider sits out, or null. */
export function providerIssue(lastErrorText) {
	const kind = errorKind(lastErrorText);
	if (kind === "credit") return "OUT OF CREDIT";
	if (kind === "auth") return "KEY REJECTED";
	if (kind === "busy") return "BUSY";
	return null;
}
