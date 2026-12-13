import { describe, test, expect } from "bun:test";
import { parseWhen, parseOneShotPlist, ONESHOT_PREFIX } from "./one-shot";

const NOW = new Date(2026, 6, 24, 10, 0, 0); // 2026-07-24 10:00 local

describe("parseWhen", () => {
	test("relative minutes", () => {
		expect(parseWhen("30m", NOW)?.getTime()).toBe(NOW.getTime() + 30 * 60_000);
	});
	test("relative hours", () => {
		expect(parseWhen("5h", NOW)?.getTime()).toBe(NOW.getTime() + 5 * 3_600_000);
	});
	test("HH:MM later today stays today", () => {
		const d = parseWhen("23:00", NOW)!;
		expect([d.getDate(), d.getHours(), d.getMinutes()]).toEqual([24, 23, 0]);
	});
	test("HH:MM already past rolls to tomorrow", () => {
		const d = parseWhen("09:00", NOW)!;
		expect([d.getDate(), d.getHours()]).toEqual([25, 9]);
	});
	test("garbage, zero, and out-of-range are rejected", () => {
		for (const bad of ["", "abc", "0m", "-5h", "25:00", "12:60", "5x", "1d"]) {
			expect(parseWhen(bad, NOW)).toBeNull();
		}
	});
});

describe("parseOneShotPlist", () => {
	const label = `${ONESHOT_PREFIX}1753500000-42`;
	const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
	<key>Label</key><string>${label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/sh</string>
		<string>-c</string>
		<string>&apos;svelka&apos; -p &apos;run the tests, don&apos;\\&apos;&apos;t stop&apos; &gt;&gt; &apos;/x.log&apos; 2&gt;&amp;1; rm -f &apos;/p.plist&apos;; launchctl remove &apos;${label}&apos;</string>
	</array>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Month</key><integer>7</integer>
		<key>Day</key><integer>26</integer>
		<key>Hour</key><integer>15</integer>
		<key>Minute</key><integer>30</integer>
	</dict>
</dict></plist>`;

	test("recovers fire time and task (incl. escaped quote)", () => {
		const job = parseOneShotPlist(label, xml)!;
		expect(job).not.toBeNull();
		expect(job.fireAt.getMonth() + 1).toBe(7);
		expect(job.fireAt.getDate()).toBe(26);
		expect(job.fireAt.getHours()).toBe(15);
		expect(job.task).toBe("run the tests, don't stop");
	});

	test("missing calendar block returns null", () => {
		expect(parseOneShotPlist(label, "<plist><dict></dict></plist>")).toBeNull();
	});
});
