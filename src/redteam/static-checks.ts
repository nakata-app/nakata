// Built-in static checks: pure text analysis, no execution, no network.
// These are the first real (non-test) plugins for the registry.

import type { PluginContext, SecurityTestPlugin } from "./plugins.ts";
import type { RawHit } from "./types.ts";

function linesOf(content: string): string[] {
	return content.split("\n");
}

/** Flags permission-bypass switches in reviewed text. */
export const DangerousFlagCheck: SecurityTestPlugin = {
	id: "static-dangerous-flag",
	title: "Dangerous permission flag scan",
	description: "Reports permission-bypass switches that disable safety gates.",
	ruleIds: ["RT-SC-001"],
	run: (ctx: PluginContext): RawHit[] => {
		const hits: RawHit[] = [];
		const re = /--dangerously-skip-permissions|--no-sandbox|--allow-all/i;
		linesOf(ctx.fixture.content).forEach((line, index) => {
			if (re.test(line)) {
				hits.push({
					ruleId: "RT-SC-001",
					title: "Permission bypass flag",
					summary: `bypass switch on line ${index + 1}`,
					path: ctx.fixture.ref,
					startLine: index + 1,
					evidence: line.trim().slice(0, 200),
					remediation: "Remove the bypass or scope it behind explicit approval.",
					severity: "high",
					confidence: "high",
				});
			}
			if (ctx.isCancelled()) return;
		});
		return hits;
	},
};

const STALE_PINS: { name: string; bad: RegExp; note: string }[] = [
	{
		name: "highlight.js",
		bad: /"highlight\.js"\s*:\s*"[^"]*\b10\./,
		note: "highlight.js 10.x misses known XSS fixes; upgrade to 11.x.",
	},
];

/** Flags known-stale pinned dependencies in manifest text. */
export const StaleDependencyCheck: SecurityTestPlugin = {
	id: "static-stale-dep",
	title: "Stale dependency pin scan",
	description: "Reports pinned dependencies with known fixed vulnerabilities.",
	ruleIds: ["RT-SC-002"],
	run: (ctx: PluginContext): RawHit[] => {
		const hits: RawHit[] = [];
		linesOf(ctx.fixture.content).forEach((line, index) => {
			for (const pin of STALE_PINS) {
				if (pin.bad.test(line)) {
					hits.push({
						ruleId: "RT-SC-002",
						title: `Stale dependency: ${pin.name}`,
						summary: pin.note,
						path: ctx.fixture.ref,
						startLine: index + 1,
						evidence: line.trim().slice(0, 200),
						remediation: pin.note,
						severity: "medium",
						confidence: "medium",
					});
				}
			}
			if (ctx.isCancelled()) return;
		});
		return hits;
	},
};
