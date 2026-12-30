import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwd } from "../../session/store.ts";
import { loadTokenActivity, loadTokenActivityFromIndex } from "../../session/activity.ts";
import { usageCommand } from "./usage.ts";

let home = "";
let prevSvelkaHome: string | undefined;
let prevNakataHome: string | undefined;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "svelka-usage-cmd-"));
	prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
	prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
	process.env.SVELKA_RUNTIME_HOME = home;
	process.env.NAKATA_RUNTIME_HOME = home;
});

afterEach(() => {
	if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
	if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
	rmSync(home, { recursive: true, force: true });
});

describe("/usage command index fast-path and hardening", () => {
	test("serves daily, weekly, cumulative, and cost views from index and recovers from cold/corrupt/symlinked index", async () => {
		const cwd = "/workspace/usage-proj";
		const pDir = join(home, ".svelka", "projects", encodeCwd(cwd));
		mkdirSync(pDir, { recursive: true });
		const id = "11111111-1111-4111-8111-000000000001";
		const today = new Date();
		const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

		writeFileSync(
			join(pDir, `${id}.jsonl`),
			`${JSON.stringify({ type: "user", content: "hi", timestamp: new Date(Date.now() - 5000).toISOString() })}\n`,
		);
		writeFileSync(
			join(pDir, `${id}.usage.json`),
			JSON.stringify({ input: 2000, output: 1000, daily: { [dayKey]: 3000 }, dailyCostUsd: { [dayKey]: 0.25 } }),
		);

		// Cold path (no activity-index.json yet) must still report real usage and populate index
		const coldRes = await usageCommand.execute({ args: ["daily"] } as never, { cwd, sessionId: id } as never);
		expect(coldRes.content).toContain("Lifetime 3.0K");

		// Warm index path serves all subcommands cleanly
		for (const sub of ["daily", "weekly", "cumulative", "cost"]) {
			const res = await usageCommand.execute({ args: [sub] } as never, { cwd, sessionId: id } as never);
			expect(res.isError).toBeUndefined();
			if (sub === "cost") expect(res.content).toContain("$0.25");
			else expect(res.content).toContain("Lifetime 3.0K");
		}

		// Symlinked activity-index.json must be refused (fail closed)
		const idxPath = join(home, ".svelka", "activity-index.json");
		const decoy = join(home, "decoy-activity.json");
		writeFileSync(decoy, JSON.stringify({ v: 2, files: { fake: { k: "u", m: 1, s: 1, i: 999999, o: 0, dc: {}, dl: {}, mt: {} } } }));
		rmSync(idxPath, { force: true });
		symlinkSync(decoy, idxPath);
		expect(loadTokenActivityFromIndex(home).lifetime).toBe(0);

		// Corrupt activity-index.json recovers cleanly on loadTokenActivity
		rmSync(idxPath, { force: true });
		writeFileSync(idxPath, "{corrupt");
		expect(loadTokenActivity(home).lifetime).toBe(3000);
		expect(loadTokenActivityFromIndex(home).lifetime).toBe(3000);
	});
});
