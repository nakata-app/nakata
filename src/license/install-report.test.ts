import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installReportPath, reportFirstInstall } from "./install-report.ts";

test("open-source build never sends outbound install pings", async () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-install-"));
	const calls: string[] = [];
	const fetchImpl = async (input: string | URL | Request) => {
		calls.push(String(input));
		return new Response("{}", { status: 200 });
	};
	try {
		const res = await reportFirstInstall(
			home,
			{ SVELKA_INSTALL_URL: "https://example.test/install" },
			fetchImpl,
		);
		expect(res).toBe(false);
		expect(calls).toEqual([]);
		expect(installReportPath(home)).toContain("install-reported");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
