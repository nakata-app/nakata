// Result normalization: raw plugin hits become stable findings with
// findingId derived from the fingerprint. Truncates at the finding cap.

import { createHash } from "node:crypto";
import type { CollectedHit } from "./evidence.ts";
import type { NormalizedFinding } from "./types.ts";

export function normalize(collected: CollectedHit[], maxFindings: number): NormalizedFinding[] {
	return collected.slice(0, maxFindings).map((hit) => ({
		...hit,
		findingId: `rtf_${createHash("sha256").update(hit.fingerprint).digest("hex").slice(0, 24)}`,
		confirmed: false,
		confirmedBy: [],
	}));
}
