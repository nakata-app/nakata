import { afterEach, describe, expect, it } from "bun:test";
import { classifyTurnAuthority } from "../instruction-compiler/turn-authority.ts";
import { checkPermission } from "./engine.ts";
import { clearTurnAuthorityGate, setTurnAuthorityGate } from "./mode.ts";
import type { PermissionConfig, PermissionContext } from "./types.ts";

// Full-chain proof AFTER the turn-authority gate removal: user turns are
// still classified (task-state, stale-task semantics, turn-boundary marker),
// but classification never denies tools. The permission engine treats every
// user-origin turn as tool-authorized.

afterEach(() => clearTurnAuthorityGate());

const cfg: PermissionConfig = { mode: "default" };
const ctx: PermissionContext = { cwd: "/repo" };

function armFromTurn(text: string, opts: { hasResumableTask?: boolean; hasActiveTask?: boolean } = {}) {
	const a = classifyTurnAuthority(text, opts);
	setTurnAuthorityGate(a.authority, a.kind);
	return a;
}

function decide(tool: string, readOnly: boolean, input: unknown = {}) {
	return checkPermission(tool, input, cfg, { ...ctx, toolIsReadOnly: readOnly });
}

const MUTATORS: Array<[string, boolean]> = [
	["Write", false],
	["Edit", false],
	["Bash", false],
	["Task", false],
	["WireSend", false],
	["UpdateWorkState", false],
	["SetGoal", false],
	["Workflow", false],
	["ComputerAct", false],
	["ComputerLaunchApp", false],
	["ComputerWindow", false],
	["ComputerHover", false],
	["ComputerDrag", false],
	["ComputerPointer", false],
	["ComputerCursorOverlay", false],
];
const READERS: Array<[string, boolean]> = [
	["Read", true],
	["Grep", true],
	["Glob", true],
	["LS", true],
	["ComputerStatus", true],
	["ComputerSnapshot", true],
	["ComputerGet", true],
	["ComputerIs", true],
	["ComputerScreenshot", true],
];

describe("stale task + 'selam' → classification stays, structural lock gone", () => {
	it("SOCIAL turn is still NONE/SOCIAL for task-state but never denies a tool", () => {
		const a = armFromTurn("selam", { hasResumableTask: true });
		expect(a.authority).toBe("NONE");
		expect(a.kind).toBe("SOCIAL");
		for (const [tool, ro] of MUTATORS) {
			const d = decide(tool, ro, tool === "Bash" ? { command: "rm -rf /tmp/x" } : {});
			expect(d.reason ?? "").not.toContain("turn authority");
		}
		expect(decide("Read", true).behavior).toBe("allow");
	});
});

describe("'hangi branch'teyiz?' → QUESTION classification, no structural denial", () => {
	it("QUESTION turn is NONE, read-only runs, and Write is no longer denied by turn authority", () => {
		const a = armFromTurn("şu an hangi branch'teyiz?", { hasActiveTask: false });
		expect(a.authority).toBe("NONE");
		expect(a.kind).toBe("QUESTION");
		for (const [tool, ro] of READERS) {
			expect(decide(tool, ro).behavior).not.toBe("deny");
		}
		expect(decide("Bash", false, { command: "cat .git/HEAD" }).behavior).toBe("allow");
		expect(decide("Bash", false, { command: "git branch --show-current" }).reason ?? "").not.toContain("turn authority");
		expect(decide("Bash", false, { command: "wire discover" }).reason ?? "").not.toContain("turn authority");
		expect(decide("WebFetch", false, { url: "https://x.com/hrsh7th/status/2122235368179462145" }).reason ?? "").not.toContain("turn authority");
		const w = decide("Write", false);
		expect(w.behavior).not.toBe("deny");
		expect(w.reason ?? "").not.toContain("turn authority");
	});
});

describe("live regression scenarios in bypassPermissions", () => {
	const bypass: PermissionConfig = { mode: "bypassPermissions" };

	it("URL + 'bunun mantığı ne' allows WebFetch and curl inspection", () => {
		const a = armFromTurn("https://x.com/hrsh7th/status/2122235368179462145?a=9T8KKANHJ2y6Eqy5-R0&s=46 bunun mantığı ne");
		expect(a.kind).toBe("QUESTION");
		expect(checkPermission("WebFetch", { url: "https://x.com/hrsh7th/status/2122235368179462145" }, bypass, { ...ctx, toolIsReadOnly: false }).behavior).toBe("allow");
		expect(checkPermission("Bash", { command: "curl -s https://api.fxtwitter.com/hrsh7th/status/2122235368179462145" }, bypass, { ...ctx, toolIsReadOnly: false }).behavior).toBe("allow");
	});

	it("'tüm aktifleri görüyor musun artık' allows wire discover", () => {
		const a = armFromTurn("tüm aktifleri görüyor musun artık");
		expect(a.kind).toBe("QUESTION");
		expect(checkPermission("Bash", { command: "wire discover" }, bypass, { ...ctx, toolIsReadOnly: false }).behavior).toBe("allow");
	});

	it("'bu mantığı düzeltmeni istiyorum bu davranış biçimi çok yanlış' authorizes TASK and Edit/Bash", () => {
		const a = armFromTurn("bu mantığı düzeltmeni istiyorum bu davranış biçimi çok yanlış");
		expect(a.kind).toBe("TASK");
		expect(a.authority).toBe("TASK");
		expect(checkPermission("Edit", { file_path: "/repo/a.ts" }, bypass, { ...ctx, toolIsReadOnly: false }).behavior).toBe("allow");
		expect(checkPermission("Bash", { command: "bun test" }, bypass, { ...ctx, toolIsReadOnly: false }).behavior).toBe("allow");
	});
});

describe("'src/foo.ts'i düzelt' → normal task tools run", () => {
	it("TASK turn does not deny any tool by turn authority", () => {
		const a = armFromTurn("src/foo.ts'i düzelt");
		expect(a.authority).toBe("TASK");
		for (const [tool, ro] of [...MUTATORS, ...READERS]) {
			const d = decide(tool, ro);
			expect(d.reason ?? "").not.toContain("turn authority");
		}
	});
});

describe("'devam et' (resumable) → task tools run", () => {
	it("CONTINUE turn does not deny mutation by turn authority", () => {
		const a = armFromTurn("devam et", { hasResumableTask: true });
		expect(a.authority).toBe("CONTINUE");
		expect(decide("Write", false).reason ?? "").not.toContain("turn authority");
	});
});

describe("'iptal' → 'selam' → no old tool work restarts (structural lock removed)", () => {
	it("cancel then greeting: classification stands, tools follow normal policy", () => {
		const cancel = armFromTurn("iptal", { hasResumableTask: true });
		expect(cancel.authority).toBe("NONE");
		expect(cancel.kind).toBe("CANCEL");
		expect(decide("Write", false).reason ?? "").not.toContain("turn authority");
		expect(decide("Bash", false, { command: "find ~" }).reason ?? "").not.toContain("turn authority");
		clearTurnAuthorityGate();
		const hi = armFromTurn("selam", { hasResumableTask: false });
		expect(hi.authority).toBe("NONE");
		for (const [tool, ro] of MUTATORS) {
			expect(decide(tool, ro).reason ?? "").not.toContain("turn authority");
		}
	});
});

describe("Computer Use permission boundary", () => {
	it("observations are read-only while desktop actions require normal default-mode approval", () => {
		expect(decide("ComputerStatus", true).behavior).toBe("allow");
		expect(decide("ComputerSnapshot", true).behavior).toBe("allow");
		expect(decide("ComputerAct", false).behavior).toBe("ask");
		expect(decide("ComputerLaunchApp", false).behavior).toBe("ask");
		expect(decide("ComputerWindow", false).behavior).toBe("ask");
		expect(decide("ComputerHover", false).behavior).toBe("ask");
		expect(decide("ComputerDrag", false).behavior).toBe("ask");
		expect(decide("ComputerPointer", false).behavior).toBe("ask");
		expect(decide("ComputerCursorOverlay", false).behavior).toBe("ask");
		expect(decide("ComputerScreenshot", true).behavior).toBe("allow");
	});
});

describe("peer autonomy: gate is never armed for peer-origin work", () => {
	it("with no gate armed, mutation follows normal policy (peer path untouched)", () => {
		clearTurnAuthorityGate();
		const d = decide("WireSend", false);
		expect(d.reason ?? "").not.toContain("turn authority");
	});
});
