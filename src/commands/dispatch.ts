// Run a parsed slash command against the registry + a session context, returning
// a uniform discriminated result. Shared by the CLI entrypoint (prompt
// interception) and the SlashCommand tool, so there is ONE dispatch path.

import type { CommandContext } from "./types.ts";
import type { CommandRegistry } from "./registry.ts";
import { assertEnterpriseCommandAllowed } from "../security/enterprise-policy.ts";

export type DispatchResult =
	| { kind: "unknown"; suggestion?: string }
	| { kind: "prompt"; prompt: string; additionalContext?: string; reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode" }
	| { kind: "local"; content: string; isExit?: boolean; isError?: boolean }
	| { kind: "jsx"; content: string };

/** Levenshtein distance, capped at `cap` for cheap early exit. */
export function editDistance(a: string, b: string, cap = 3): number {
	if (a === b) return 0;
	if (Math.abs(a.length - b.length) > cap) return cap + 1;
	const prev = new Array<number>(b.length + 1);
	const curr = new Array<number>(b.length + 1);
	for (let j = 0; j <= b.length; j++) prev[j] = j;
	for (let i = 1; i <= a.length; i++) {
		curr[0] = i;
		let rowMin = curr[0];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
			if (curr[j]! < rowMin) rowMin = curr[j]!;
		}
		if (rowMin > cap) return cap + 1;
		prev.splice(0, prev.length, ...curr);
	}
	return prev[b.length]!;
}

/** Best-matching command name within 2 edits, or undefined. */
export function suggestCommand(
	registry: CommandRegistry,
	name: string,
): string | undefined {
	let best: string | undefined;
	let bestDist = 3;
	for (const cmd of registry.all()) {
		const dist = editDistance(name, cmd.name, 2);
		if (dist === 0) continue; // exact match: dispatch already handled it
		if (dist < bestDist) {
			bestDist = dist;
			best = cmd.name;
		}
	}
	return best;
}

export async function dispatchCommand(
	registry: CommandRegistry,
	name: string,
	args: string[],
	raw: string,
	ctx: CommandContext,
): Promise<DispatchResult> {
	const cmd = registry.get(name);
	if (!cmd) {
		const suggestion = suggestCommand(registry, name);
		return suggestion ? { kind: "unknown", suggestion } : { kind: "unknown" };
	}

	const input = { args, raw };
	try {
		assertEnterpriseCommandAllowed(name, registry.getSource(name));
		if (cmd.type === "prompt") {
			const r = await cmd.execute(input, ctx);
			return {
				kind: "prompt",
				prompt: r.prompt,
				additionalContext: r.additionalContext,
				reasoningEffort: r.reasoningEffort,
			};
		}
		if (cmd.type === "jsx") {
			const r = await cmd.execute(input, ctx);
			return { kind: "jsx", content: r.content };
		}
		// local
		const r = await cmd.execute(input, ctx);
		return {
			kind: "local",
			content: r.content,
			isExit: r.isExit,
			isError: r.isError,
		};
	} catch (err) {
		return {
			kind: "local",
			content: `Command /${name} failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
			isError: true,
		};
	}
}
