// Tests for the CronCreate plist generator: EnvironmentVariables injection
// marks scheduled runs (SVELKA_CRON=1) so headless memory write-back engages,
// and values survive XML escaping.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildPlist, cronHeadlessArgs } from "./cron-create.ts";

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

	test("output is a valid plist (plutil lint)", () => {
		if (process.platform !== "darwin") return;
		const xml = buildPlist("com.svelka.cron.t", ["/bin/svelka", "-p", "hi"], base, {
			SVELKA_CRON: "1",
		});
		const dir = mkdtempSync(join(tmpdir(), "svelka-plist-"));
		try {
			const p = join(dir, "t.plist");
			require("node:fs").writeFileSync(p, xml, "utf8");
			execFileSync("plutil", ["-lint", p], { encoding: "utf8" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
