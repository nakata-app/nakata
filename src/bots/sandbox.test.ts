import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botSeatbeltProfile, confineAgent } from "./sandbox.ts";

const noSandbox = () => null;

test("the agent may write anything but approval decisions and bot files", () => {
	const bots = join(mkdtempSync(join(tmpdir(), "bot-sb-")), "bots");
	mkdirSync(join(bots, "approvals"), { recursive: true });
	mkdirSync(join(bots, "runs", "ops"), { recursive: true });
	const { command, env, skipped } = confineAgent(["/bin/sh", "-c", [
		`echo p > "${bots}/approvals/r-a1.json"`,
		`echo d > "${bots}/approvals/r-a1.decision" 2>/dev/null || echo decision-denied`,
		`echo b > "${bots}/ops.json" 2>/dev/null || echo bot-file-denied`,
		`echo r > "${bots}/runs/ops/r.json"`,
		`echo l > "${bots}/ops.last"`,
		"/bin/ps -o pid= -p $$ >/dev/null && echo ps-works",
	].join("; ")], bots, "/tmp", {}, noSandbox);
	if (skipped) return; // not macOS, or this test process is itself sandboxed
	expect(env.NAKATA_BOT_SEATBELTED).toBe("1");
	const out = spawnSync(command[0]!, command.slice(1), { encoding: "utf8" }).stdout;
	expect(out).toContain("decision-denied");
	expect(out).toContain("bot-file-denied");
	expect(out).toContain("ps-works");
	expect(existsSync(join(bots, "approvals", "r-a1.decision"))).toBe(false);
	expect(existsSync(join(bots, "ops.json"))).toBe(false);
	// What a run legitimately writes still works: pending approvals, records, last result.
	for (const f of ["approvals/r-a1.json", "runs/ops/r.json", "ops.last"]) expect(existsSync(join(bots, f))).toBe(true);
	// The owner, outside the sandbox, still decides.
	writeFileSync(join(bots, "approvals", "r-a1.decision"), "{}");
});

test("the guard is not stacked or forced where it cannot apply", () => {
	expect(confineAgent(["a"], "/b", "/c", { NAKATA_BOT_SEATBELTED: "1" }, noSandbox)).toEqual({ command: ["a"], env: {}, skipped: null });
	expect(confineAgent(["a"], "/b", "/c", { NAKATA_BOT_SEATBELT: "0" }, noSandbox).skipped).toBe("NAKATA_BOT_SEATBELT=0");
	if (process.platform === "darwin") {
		expect(confineAgent(["a"], "/b", "/c", {}, () => ({ kind: "seatbelt" }) as never).skipped).toContain("cannot nest");
	}
	expect(botSeatbeltProfile("/b")).not.toContain("sudo\"");
	expect(botSeatbeltProfile("/Users/x/.nakata/bots")).toContain('(deny file-write* (regex #"^/Users/x/\\.nakata/bots/approvals/[^/]+\\.decision$"))');
});
