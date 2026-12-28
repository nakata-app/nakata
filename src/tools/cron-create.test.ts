// Tests for the CronCreate plist generator: EnvironmentVariables injection
// marks scheduled runs (SVELKA_CRON=1) so headless memory write-back engages,
// and values survive XML escaping.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildPlist, cronHeadlessArgs, cronToLaunchdSchedule } from "./cron-create.ts";
import { describePlistSchedule } from "./cron-list.ts";

describe("cron-create buildPlist", () => {
	const base = { Hour: 8, Minute: 0 };

	test("scheduled runs use structured json result records", () => {
		expect(cronHeadlessArgs("daily report")).toEqual(["-p", "daily report", "--output-format", "json"]);
	});

	test("injects EnvironmentVariables when env vars are given", () => {
		const xml = buildPlist("com.svelka.cron.t", ["/bin/svelka", "-p", "hi"], base, {
			SVELKA_CRON: "1",
		});
		expect(xml).toContain("<key>EnvironmentVariables</key>");
		expect(xml).toContain("<key>SVELKA_CRON</key>");
		expect(xml).toContain("<string>1</string>");
		expect(xml.indexOf("EnvironmentVariables")).toBeGreaterThan(-1);
	});

	test("omits EnvironmentVariables without env vars", () => {
		const xml = buildPlist("com.svelka.cron.t", ["/bin/svelka", "-p", "hi"], base);
		expect(xml).not.toContain("EnvironmentVariables");
	});

	test("escapes XML-special characters in prompt and env values", () => {
		const xml = buildPlist(
			"com.svelka.cron.t",
			["/bin/svelka", "-p", 'say "hi" & <bye>'],
			base,
			{ SVELKA_CRON: "1" },
		);
		expect(xml).toContain("&amp;");
		expect(xml).toContain("&quot;");
		expect(xml).not.toContain("<bye>");
	});

	test("macOS launchd supports */5, */7, ranges, and lists and passes plutil -lint", () => {
		const every5 = cronToLaunchdSchedule("*/5 * * * *");
		expect(every5).toEqual({
			kind: "calendar",
			entries: Array.from({ length: 12 }, (_, i) => ({ Minute: i * 5 })),
		});
		const xml5 = buildPlist("com.nakata.cron.p5", ["/bin/nakata", "-p", "check"], every5!, { NAKATA_CRON: "1" });
		expect(xml5).toContain("<array>");
		expect(describePlistSchedule(xml5)).toBe("every 5m");

		const every7 = cronToLaunchdSchedule("*/7 * * * *");
		expect(every7).toEqual({ kind: "interval", seconds: 420 });
		const xml7 = buildPlist("com.nakata.cron.p7", ["/bin/nakata", "-p", "check"], every7!, { NAKATA_CRON: "1" });
		expect(xml7).toContain("<key>StartInterval</key>");
		expect(xml7).toContain("<integer>420</integer>");
		expect(describePlistSchedule(xml7)).toBe("every 7m");

		const workdays = cronToLaunchdSchedule("30 9,18 * * 1-5");
		expect(workdays?.kind).toBe("calendar");
		expect(workdays?.kind === "calendar" && workdays.entries.length).toBe(10);
		const xmlWork = buildPlist("com.nakata.cron.work", ["/bin/nakata", "-p", "check"], workdays!, { NAKATA_CRON: "1" });
		expect(describePlistSchedule(xmlWork)).toContain("weekday 1 at 09:30");

		if (process.platform !== "darwin") return;
		const dir = mkdtempSync(join(tmpdir(), "svelka-plist-"));
		try {
			for (const [name, xml] of [["t.plist", buildPlist("com.svelka.cron.t", ["/bin/svelka", "-p", "hi"], base, { SVELKA_CRON: "1" })], ["p5.plist", xml5], ["p7.plist", xml7], ["work.plist", xmlWork]] as const) {
				const p = join(dir, name);
				require("node:fs").writeFileSync(p, xml, "utf8");
				execFileSync("plutil", ["-lint", p], { encoding: "utf8" });
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
