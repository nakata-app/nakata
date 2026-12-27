import { describe, expect, test } from "bun:test";
import {
	buildRegistry,
	parseToolProfile,
	resolveToolProfileNames,
	scoutToolNames,
	TOOL_PROFILE_NAMES,
} from "../cli/registry-setup.ts";
import { checkToolSchemaBudget, measureToolDefinitions, type ToolSchemaBudgetBaseline } from "./schema-budget.ts";

describe("tool-schema budget and profiles", () => {
	test("scout < minimal < lean < interactive <= full in wire bytes and token budget", () => {
		const reg = buildRegistry();
		const sizes: Record<string, ReturnType<typeof measureToolDefinitions>> = {};
		for (const profile of TOOL_PROFILE_NAMES) {
			const names = resolveToolProfileNames(profile);
			if (names === null) {
				reg.clearVisible();
			} else {
				reg.setVisible(names);
			}
			sizes[profile] = measureToolDefinitions(reg.toVisibleDefinitions());
		}

		expect(sizes.scout!.count).toBe(scoutToolNames().length);
		expect(sizes.scout!.wireBytes).toBeLessThan(sizes.minimal!.wireBytes);
		expect(sizes.minimal!.wireBytes).toBeLessThan(sizes.lean!.wireBytes);
		expect(sizes.lean!.wireBytes).toBeLessThan(sizes.interactive!.wireBytes);
		expect(sizes.interactive!.wireBytes).toBeLessThanOrEqual(sizes.full!.wireBytes);
		// Scout profile stays ultra-lean (< 3,500 estimated tokens)
		expect(sizes.scout!.estimatedTokens).toBeLessThan(3500);
	});

	test("parseToolProfile normalizes valid profiles and rejects garbage", () => {
		expect(parseToolProfile("SCOUT")).toBe("scout");
		expect(parseToolProfile(" minimal ")).toBe("minimal");
		expect(parseToolProfile("lean")).toBe("lean");
		expect(parseToolProfile("interactive")).toBe("interactive");
		expect(parseToolProfile("full")).toBe("full");
		expect(parseToolProfile("unknown-tier")).toBeUndefined();
		expect(parseToolProfile(undefined)).toBeUndefined();
	});

	test("checkToolSchemaBudget fails when wire bytes exceed growth cap or unapproved tools are added", () => {
		const baseDefs = [
			{ name: "Read", description: "Read file", parametersJsonSchema: { type: "object" } },
			{ name: "Glob", description: "Glob files", parametersJsonSchema: { type: "object" } },
		];
		const baseMeasure = measureToolDefinitions(baseDefs);
		const baseline: ToolSchemaBudgetBaseline = {
			schemaVersion: 1,
			estimator: "utf8-bytes/3.6",
			maxGrowthPct: 10,
			profiles: { scout: baseMeasure },
		};

		// Identical measurement passes
		expect(checkToolSchemaBudget({ scout: baseMeasure }, baseline).ok).toBe(true);

		// Bloated schema fails bytes_exceeded
		const bloated = measureToolDefinitions([
			{ name: "Read", description: "Read file ".repeat(40), parametersJsonSchema: { type: "object" } },
			{ name: "Glob", description: "Glob files", parametersJsonSchema: { type: "object" } },
		]);
		const bloatRes = checkToolSchemaBudget({ scout: bloated }, baseline);
		expect(bloatRes.ok).toBe(false);
		expect(bloatRes.violations.some((v) => v.kind === "bytes_exceeded")).toBe(true);

		// Added tool fails tools_changed even within byte growth
		const expanded = measureToolDefinitions([
			...baseDefs,
			{ name: "LS", description: "ls", parametersJsonSchema: {} },
		]);
		const addRes = checkToolSchemaBudget({ scout: expanded }, baseline, { maxGrowthPct: 200 });
		expect(addRes.ok).toBe(false);
		expect(addRes.violations.some((v) => v.kind === "tools_changed" && v.detail.includes("LS"))).toBe(true);
	});
});
