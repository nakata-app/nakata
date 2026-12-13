#!/usr/bin/env bun
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTokenActivity, renderCumulativeActivity, renderDailyActivity, renderWeeklyActivity } from "../src/session/activity.ts";

const home = join(process.env.TMPDIR ?? "/tmp", `svelka-usage-${process.pid}`);
const dir = join(home, ".svelka", "projects", "project");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "one.usage.json"), JSON.stringify({ input: 700, output: 300, daily: { "2026-07-11": 400, "2026-07-12": 600 } }));
writeFileSync(join(dir, "one.jsonl"), [
	JSON.stringify({ type: "user", timestamp: "2026-07-12T08:00:00Z" }),
	JSON.stringify({ type: "assistant", timestamp: "2026-07-12T10:15:00Z" }),
].join("\n"));

const activity = loadTokenActivity(home);
const out = renderDailyActivity(activity, new Date("2026-07-12T12:00:00"));
const weekly = renderWeeklyActivity(activity, new Date("2026-07-12T12:00:00"));
const cumulative = renderCumulativeActivity(activity, new Date("2026-07-12T12:00:00"));
const checks = [
	activity.lifetime === 1000,
	activity.peak === 600,
	activity.bestStreak === 2,
	activity.longestTaskMs === 2 * 60 * 60 * 1000 + 15 * 60 * 1000,
	out.includes("Token activity   last 12 months"),
	out.includes("Lifetime 1.0K · Peak 600"),
	out.includes("Longest task 2h 15m"),
	out.includes("Su  ") && out.includes("Sa  "),
	out.includes("Less · ░ ▒ ▓ █ More"),
	weekly.includes("weekly · last 12 weeks") && weekly.includes("Jul  5–11") && weekly.includes("600"),
	cumulative.includes("cumulative · last 12 months") && cumulative.includes("Jul 2026") && cumulative.includes("1.0K"),
];
rmSync(home, { recursive: true, force: true });
checks.forEach((ok, i) => console.error(`  ${ok ? "ok  " : "FAIL"} activity ${i + 1}`));
process.exit(checks.every(Boolean) ? 0 : 1);
