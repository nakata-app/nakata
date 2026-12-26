#!/usr/bin/env bun
// Smoke test: Nest recursive orchestration system.
// Hermetic: no network, no model calls, no provider needed.

import {
	isNestProfileName,
	MAX_NEST_DEPTH,
	MAX_NEST_PER_DISPATCH,
	NEST_PROFILE_NAMES,
	NEST_PROFILES,
} from "../src/director/profiles.ts";

// Mirrors the orchestration tools that must never carry zeusEligible.
// Write/Edit/MultiEdit/NotebookEdit are intentionally zeusEligible since
// d376cff2 (write-enabled editor profile); only Agent/Zeus stay forbidden.
// Not imported from profiles.ts (there is no denylist export anymore); this is
// the test's own independent expectation of what "forbidden" means.
const EXPECT_NEVER_ZEUS_ELIGIBLE = new Set([
	"Agent",
	"Zeus",
]);

import { buildRegistry } from "../src/cli/registry-setup.ts";
import { buildNestRegistry } from "../src/director/nest.ts";
import { nestTool } from "../src/tools/nest.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

// ── 1. Nest profiles ─────────────────────────────────────────────────────────
const profileNames = Object.keys(NEST_PROFILES);
check("6 Nest profiles defined", profileNames.length === 6);
check("all profile names match NEST_PROFILE_NAMES",
	profileNames.every(n => NEST_PROFILE_NAMES.includes(n as any)));
check("isNestProfileName returns true for valid names",
	NEST_PROFILE_NAMES.every(n => isNestProfileName(n)));
check("isNestProfileName returns false for invalid name",
	!isNestProfileName("garbage"));
check("isNestProfileName returns false for Zeus profile",
	!isNestProfileName("scout"));

// Every Nest profile includes "Nest" tool
for (const name of NEST_PROFILE_NAMES) {
	const p = NEST_PROFILES[name];
	check(`profile ${name} includes Nest`, p.tools.includes("Nest"));
	check(`profile ${name} maxTurns positive`, p.maxTurns > 0);
	check(`profile ${name} has non-empty tools`, p.tools.length >= 2);
}

// ── 2. Nest profiles don't include forbidden tools ───────────────────────────
for (const name of NEST_PROFILE_NAMES) {
	const p = NEST_PROFILES[name];
	for (const forbidden of EXPECT_NEVER_ZEUS_ELIGIBLE) {
		check(`profile ${name} does NOT include ${forbidden}`,
			!p.tools.includes(forbidden));
	}
}

// ── 3. Whitelist: write/orchestration tools never carry zeusEligible ────────
const baseRegistry = buildRegistry();
check("base registry is a ToolRegistry", baseRegistry instanceof ToolRegistry);
for (const forbidden of EXPECT_NEVER_ZEUS_ELIGIBLE) {
	const t = baseRegistry.get(forbidden);
	check(`${forbidden} does NOT carry zeusEligible`, t?.zeusEligible !== true);
}
check("Nest itself DOES carry zeusEligible", baseRegistry.get("Nest")?.zeusEligible === true);
check("Read DOES carry zeusEligible", baseRegistry.get("Read")?.zeusEligible === true);

// ── 4. Nest registry building ────────────────────────────────────────────────
for (const name of NEST_PROFILE_NAMES) {
	const subRegistry = buildNestRegistry(NEST_PROFILES[name], baseRegistry);
	const tools = subRegistry.toDefinitions();
	check(`buildNestRegistry ${name}: registry created`, subRegistry instanceof ToolRegistry);
	// Must have at least the profile's allowed tools (minus forbidden)
	const expectedMin = NEST_PROFILES[name].tools.filter(t => !EXPECT_NEVER_ZEUS_ELIGIBLE.has(t)).length;
	check(`buildNestRegistry ${name}: at least ${expectedMin} tools`, tools.length >= expectedMin);
	// Must include Nest
	check(`buildNestRegistry ${name}: includes Nest`,
		tools.some(t => t.name === "Nest"));
	// Must NOT include forbidden tools
	for (const forbidden of EXPECT_NEVER_ZEUS_ELIGIBLE) {
		check(`buildNestRegistry ${name}: excludes ${forbidden}`,
			!tools.some(t => t.name === forbidden));
	}
}

// ── 5. Nest tool definition ──────────────────────────────────────────────────
check("nestTool name is Nest", nestTool.name === "Nest");
check("nestTool description non-empty", nestTool.description.length > 50);
check("nestTool has inputSchema", typeof nestTool.inputSchema === "object");
check("nestTool inputSchema has tasks array",
	(nestTool.inputSchema as any)?.properties?.tasks?.type === "array");

// ── 6. Nest tool registered ──────────────────────────────────────────────────
const fullRegistry = buildRegistry();
const nestInRegistry = fullRegistry.get("Nest");
check("Nest tool in full registry", nestInRegistry !== undefined);
check("Nest tool has execute", typeof nestInRegistry?.execute === "function");

// ── 7. Nest tool input validation (no provider needed) ───────────────────────
const mockCtx: ToolContext = {
	cwd: "/tmp",
	env: {},
	readFileState: new Map(),
};

// No dispatchNest → error
async function testNoDispatch() {
	const result = await nestTool.execute({ tasks: [{ type: "nest-scout", task: "test" }] }, mockCtx);
	return result.isError === true && result.content.includes("not available");
}
void testNoDispatch().then(ok => check("Nest tool: errors when dispatchNest absent", ok));

// Empty tasks → error
async function testEmptyTasks() {
	const ctx = { ...mockCtx, dispatchNest: async () => ({ content: "ok" }) };
	const result = await nestTool.execute({ tasks: [] }, ctx);
	return result.isError === true && result.content.includes("non-empty");
}
void testEmptyTasks().then(ok => check("Nest tool: errors on empty tasks", ok));

// Bad type → error
async function testBadType() {
	const ctx = { ...mockCtx, dispatchNest: async () => ({ content: "ok" }) };
	const result = await nestTool.execute({ tasks: [{ type: "scout", task: "test" }] }, ctx);
	return result.isError === true && result.content.includes("invalid Nest type");
}
void testBadType().then(ok => check("Nest tool: errors on invalid type", ok));

// Empty task string → error
async function testEmptyTask() {
	const ctx = { ...mockCtx, dispatchNest: async () => ({ content: "ok" }) };
	const result = await nestTool.execute({ tasks: [{ type: "nest-scout", task: "  " }] }, ctx);
	return result.isError === true && result.content.includes("non-empty");
}
void testEmptyTask().then(ok => check("Nest tool: errors on empty task", ok));

// Valid input → calls dispatchNest
async function testValidDispatch() {
	let called = false;
	const ctx: ToolContext = {
		...mockCtx,
		dispatchNest: async (tasks) => { called = true; return { content: `dispatched ${tasks.length}` }; },
	};
	const result = await nestTool.execute(
		{ tasks: [{ type: "nest-scout", task: "audit auth" }] },
		ctx,
	);
	return !result.isError && called && result.content === "dispatched 1";
}
void testValidDispatch().then(ok => check("Nest tool: calls dispatchNest on valid input", ok));

// ── 8. Constants ─────────────────────────────────────────────────────────────
check("MAX_NEST_PER_DISPATCH = 12", MAX_NEST_PER_DISPATCH === 12);
check("MAX_NEST_DEPTH = 10 (bounded recursion)", MAX_NEST_DEPTH === 10);

// ── 9. Run async checks and report ───────────────────────────────────────────
setTimeout(() => {
	if (fail > 0) console.error(`\nsmoke-nest: ${pass} passed, ${fail} FAILED`);
	else console.error(`\nsmoke-nest: ${pass} passed, 0 failed`);
	process.exit(fail > 0 ? 1 : 0);
}, 500);
