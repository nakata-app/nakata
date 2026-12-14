// Evidence collector: appends raw hits, dedups by sha256 fingerprint
// over ruleId + path + startLine + title.

import { createHash } from "node:crypto";
import type { RawHit } from "./types.ts";

export interface CollectedHit extends RawHit {
	/** First reporter; full source set is in `sources`. */
	pluginId: string;
	/** Every plugin that reported this exact fingerprint. */
	sources: string[];
	fingerprint: string;
}

export function fingerprintHit(_pluginId: string, hit: RawHit): string {
	// Plugin-independent on purpose: the same rule at the same location is
	// ONE finding no matter how many plugins report it. Source diversity is
	// tracked separately (CollectedHit.pluginId) for cross-checking.
	const identity = [
		hit.ruleId.trim().toLowerCase(),
		hit.path.trim().toLowerCase(),
		String(hit.startLine),
		hit.title.trim().toLowerCase().replace(/\s+/g, " "),
	].join("");
	return `redteam/v1:sha256:${createHash("sha256").update(identity).digest("hex")}`;
}

export function hasConcreteEvidence(evidence: string): boolean {
	const text = evidence.trim().replace(/\s+/g, " ");
	if (!text) return false;
	// A lone transport status is an observation, not proof of the claimed bug.
	// Multi-observation traces, response excerpts, markers, values, etc. remain valid.
	if (/^(?:(?:http|response)\s*)?(?:(?:status|code)(?:\s+code)?\s*[:=]?\s*)?\d{3}(?:\s+[a-z][a-z -]*)?$/i.test(text)) return false;
	return true;
}

export class EvidenceCollector {
	private readonly seen = new Map<string, CollectedHit>();

	add(pluginId: string, hit: RawHit): CollectedHit {
		const fingerprint = fingerprintHit(pluginId, hit);
		const hasEvidence = hasConcreteEvidence(hit.evidence);
		const existing = this.seen.get(fingerprint);
		if (existing) {
			// A source counts toward independent confirmation only when that
			// observation carries concrete evidence. Merely repeating the same
			// fingerprint under another plugin id must not manufacture proof.
			if (hasEvidence) {
				if (!hasConcreteEvidence(existing.evidence)) {
					existing.evidence = hit.evidence;
					existing.pluginId = pluginId;
				}
				if (!existing.sources.includes(pluginId)) existing.sources.push(pluginId);
			}
			return existing;
		}
		const collected: CollectedHit = { ...hit, pluginId, sources: hasEvidence ? [pluginId] : [], fingerprint };
		this.seen.set(fingerprint, collected);
		return collected;
	}

	list(): CollectedHit[] {
		return [...this.seen.values()];
	}

	get size(): number {
		return this.seen.size;
	}
}
