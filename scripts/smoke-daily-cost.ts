// Q2-B proof: per-day cost persists in the session usage sidecar and
// loadTokenActivity aggregates it cross-session so recentCost() can roll up
// today / 7d / 30d spend.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTokenActivity, recentCost } from "../src/session/activity.ts";
import { addUsage, loadUsage } from "../src/session/usage.ts";

let pass = 0;
let fail = 0;
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;
const check = (name: string, cond: boolean): void => {
	if (cond) {
		pass++;
		console.log(`  ok   ${name}`);
	} else {
		fail++;
		console.log(`  FAIL ${name}`);
	}
};

const home = mkdtempSync(join(tmpdir(), "svelka-cost-"));
const cwd = "/tmp/svelka-proj-x";

addUsage(cwd, "00000000-0000-4000-8000-000000000001", { input: 1000, output: 500, costUsd: 0.25 }, home);
addUsage(cwd, "00000000-0000-4000-8000-000000000001", { input: 2000, output: 1000, costUsd: 0.75 }, home);
addUsage(cwd, "00000000-0000-4000-8000-000000000002", { input: 500, output: 200, costUsd: 0.1 }, home);

const u = loadUsage(cwd, "00000000-0000-4000-8000-000000000001", home);
const today = new Date();
const dayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
check(
	"session1 dailyCostUsd accumulates (0.25+0.75=1.00)",
	near(u.dailyCostUsd?.[dayKey] ?? 0, 1.0),
);
check("session1 costUsd total = 1.00", near(u.costUsd, 1.0));

const act = loadTokenActivity(home);
check(
	"activity.dailyCost aggregates both sessions (1.00+0.10=1.10)",
	near(act.dailyCost.get(dayKey) ?? 0, 1.1),
);
check("recentCost today = 1.10", near(recentCost(act, 1), 1.1));
check("recentCost 7d includes today (>=1.10)", recentCost(act, 7) >= 1.1 - 1e-6);
check("recentCost 30d includes today (>=1.10)", recentCost(act, 30) >= 1.1 - 1e-6);

// A session with no cost must not crash aggregation.
addUsage(cwd, "00000000-0000-4000-8000-000000000003", { input: 10, output: 5 }, home);
const act2 = loadTokenActivity(home);
check("cost stays 1.10 after a cost-less turn", near(act2.dailyCost.get(dayKey) ?? 0, 1.1));

console.log(`\nsmoke-daily-cost: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
