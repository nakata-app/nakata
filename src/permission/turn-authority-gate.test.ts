import { afterEach, describe, expect, it } from "bun:test";
import {
	clearTurnAuthorityGate,
	getTurnAuthorityGate,
	getTurnKindGate,
	isBlockedByTurnAuthority,
	setTurnAuthorityGate,
} from "./mode.ts";
import { checkPermission } from "./engine.ts";
import type { PermissionConfig, PermissionContext } from "./types.ts";

// Turn-authority gate REMOVED: the harness must not derive per-turn tool
// authority from the user's message text. Classification survives in the
// instruction compiler for task-state and stale-task purposes only; the
// permission engine never blocks by it.

afterEach(() => clearTurnAuthorityGate());

const cfg: PermissionConfig = { mode: "default" };
const ctx: PermissionContext = { cwd: "/tmp/x" };

describe("turn-authority gate — lifecycle (state kept for diagnostics)", () => {
	it("is inactive by default", () => {
		expect(getTurnAuthorityGate()).toBeNull();
		expect(getTurnKindGate()).toBeNull();
		expect(isBlockedByTurnAuthority("Write", false)).toBe(false);
	});
	it("activates NONE and clears", () => {
		setTurnAuthorityGate("NONE", "SOCIAL");
		expect(getTurnAuthorityGate()).toBe("NONE");
		expect(getTurnKindGate()).toBe("SOCIAL");
		clearTurnAuthorityGate();
		expect(getTurnAuthorityGate()).toBeNull();
		expect(getTurnKindGate()).toBeNull();
	});
});

describe("isBlockedByTurnAuthority — removal regression: never blocks, for ANY kind", () => {
	for (const kind of ["SOCIAL", "CANCEL", "QUESTION", "CONVERSATION", "TASK", "CONTINUE"] as const) {
		it(`NONE + ${kind} blocks nothing`, () => {
			setTurnAuthorityGate("NONE", kind);
			for (const t of [
				"Write",
				"Edit",
				"Bash",
				"Read",
				"Grep",
				"WebFetch",
				"WebSearch",
				"WireSend",
				"Task",
				"UpdateWorkState",
				"SetGoal",
				"Workflow",
				"TodoWrite",
				"RememberPreference",
				"ToolSearch",
			]) {
				expect(isBlockedByTurnAuthority(t, false)).toBe(false);
			}
		});
	}
	it("null gate (peer-origin path) blocks nothing", () => {
		clearTurnAuthorityGate();
		expect(isBlockedByTurnAuthority("Read", true)).toBe(false);
		expect(isBlockedByTurnAuthority("Write", false)).toBe(false);
	});
	it("mutating-sounding MCP tools are not blocked either", () => {
		setTurnAuthorityGate("NONE", "SOCIAL");
		expect(isBlockedByTurnAuthority("mcp__wire__wire_send", false)).toBe(false);
		expect(isBlockedByTurnAuthority("mcp__mnemonics__mnemonics_ingest", false)).toBe(false);
	});
});

describe("checkPermission integration — no turn-authority denials", () => {
	it("NONE + SOCIAL: bypassPermissions allows Write/Bash/Read/UpdateWorkState", () => {
		setTurnAuthorityGate("NONE", "SOCIAL");
		const bypass: PermissionConfig = { mode: "bypassPermissions" };
		for (const [tool, ro] of [
			["Write", false],
			["Bash", false],
			["Read", true],
			["UpdateWorkState", false],
		] as const) {
			const d = checkPermission(tool, tool === "Bash" ? { command: "ls" } : {}, bypass, {
				...ctx,
				toolIsReadOnly: ro,
			});
			expect(d.behavior).toBe("allow");
			expect(d.reason ?? "").not.toContain("turn authority");
		}
	});
	it("NONE + QUESTION: mutating Bash is no longer denied by turn authority", () => {
		setTurnAuthorityGate("NONE", "QUESTION");
		const bypass: PermissionConfig = { mode: "bypassPermissions" };
		for (const cmd of ["rm -rf /tmp/x/a.ts", "echo hi > /tmp/out", "git commit -m nope"]) {
			const b = checkPermission("Bash", { command: cmd }, bypass, { ...ctx, toolIsReadOnly: false });
			expect(b.behavior).toBe("allow");
			expect(b.reason ?? "").not.toContain("turn authority");
		}
	});
	it("default mode: Write falls through to the normal ask path, never a turn-authority deny", () => {
		setTurnAuthorityGate("NONE", "SOCIAL");
		const d = checkPermission("Write", { file_path: "/tmp/x/a.ts", content: "x" }, cfg, {
			...ctx,
			toolIsReadOnly: false,
		});
		expect(d.reason ?? "").not.toContain("turn authority");
	});
});
