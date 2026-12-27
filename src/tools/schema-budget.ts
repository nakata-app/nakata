// Deterministic tool-schema byte/token measurement and SHA-256 fingerprint
// ratchet for Nakata's built-in tool profiles.
//
// Guards against accidental schema bloat (which inflates first-turn cache write
// costs and shrinks usable context across every session) without breaking
// dynamic runtime flexibility.

import { createHash } from "node:crypto";
import type { ToolDefinition } from "../types/core.ts";

export interface ToolProfileMeasurement {
	count: number;
	wireBytes: number;
	estimatedTokens: number;
	fingerprint: string;
	tools: string[];
}

export interface ToolSchemaBudgetBaseline {
	schemaVersion: 1;
	estimator: string;
	maxGrowthPct: number;
	profiles: Record<string, ToolProfileMeasurement>;
}

export interface ToolSchemaBudgetViolation {
	profile: string;
	kind: "missing_profile" | "bytes_exceeded" | "tools_changed";
	detail: string;
}

export interface ToolSchemaBudgetCheckResult {
	ok: boolean;
	violations: ToolSchemaBudgetViolation[];
}

/**
 * Serialize a tool definition set in canonical sorted name order (matching the
 * provider wire projection) and compute its wire size, heuristic token cost,
 * and SHA-256 declaration fingerprint.
 */
export function measureToolDefinitions(defs: readonly ToolDefinition[]): ToolProfileMeasurement {
	const canonical = [...defs]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((d) => ({
			name: d.name,
			description: d.description,
			input_schema: d.parametersJsonSchema,
		}));
	const wire = JSON.stringify(canonical);
	const wireBytes = Buffer.byteLength(wire, "utf8");
	// Matches provider wire heuristics (~3.6 UTF-8 bytes per JSON-schema token).
	const estimatedTokens = Math.ceil(wireBytes / 3.6);
	const fingerprint = createHash("sha256").update(wire).digest("hex");
	return {
		count: canonical.length,
		wireBytes,
		estimatedTokens,
		fingerprint,
		tools: canonical.map((t) => t.name),
	};
}

/**
 * Compare freshly measured tool profiles against a committed baseline.
 * Fails when:
 *   - Any baseline profile is missing
 *   - Wire bytes grow beyond `maxGrowthPct` (default 10%) over baseline
 *   - Tool count grows beyond baseline (unless baseline is refreshed)
 */
export function checkToolSchemaBudget(
	measured: Record<string, ToolProfileMeasurement>,
	baseline: ToolSchemaBudgetBaseline,
	opts?: { maxGrowthPct?: number; strictFingerprint?: boolean },
): ToolSchemaBudgetCheckResult {
	const violations: ToolSchemaBudgetViolation[] = [];
	const maxGrowthPct = opts?.maxGrowthPct ?? baseline.maxGrowthPct ?? 10;
	const strictFingerprint = opts?.strictFingerprint === true;

	for (const [profile, base] of Object.entries(baseline.profiles)) {
		const cur = measured[profile];
		if (!cur) {
			violations.push({
				profile,
				kind: "missing_profile",
				detail: `Profile "${profile}" missing from current measurement`,
			});
			continue;
		}
		const maxAllowedBytes = Math.ceil(base.wireBytes * (1 + maxGrowthPct / 100));
		if (cur.wireBytes > maxAllowedBytes) {
			const pct = (((cur.wireBytes - base.wireBytes) / Math.max(1, base.wireBytes)) * 100).toFixed(1);
			violations.push({
				profile,
				kind: "bytes_exceeded",
				detail: `Profile "${profile}" grew +${pct}% (${base.wireBytes} -> ${cur.wireBytes} bytes, cap ${maxAllowedBytes}, ~${cur.estimatedTokens} tokens)`,
			});
		}
		if (cur.count > base.count) {
			const baseSet = new Set(base.tools);
			const added = cur.tools.filter((t) => !baseSet.has(t));
			violations.push({
				profile,
				kind: "tools_changed",
				detail: `Profile "${profile}" added ${cur.count - base.count} tool(s) (${added.join(", ")}); refresh baseline with \`bun run ratchet:update\` if intentional`,
			});
		} else if (strictFingerprint && cur.fingerprint !== base.fingerprint) {
			violations.push({
				profile,
				kind: "tools_changed",
				detail: `Profile "${profile}" declaration fingerprint drifted (${base.fingerprint.slice(0, 12)} -> ${cur.fingerprint.slice(0, 12)})`,
			});
		}
	}

	return { ok: violations.length === 0, violations };
}
