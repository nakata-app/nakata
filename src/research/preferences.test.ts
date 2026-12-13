import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import { syncResearchPreferences } from "./preferences.ts";

test("syncResearchPreferences uses the device bearer and exact choices", async () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-research-prefs-"));
	try {
		saveTokens({ access_token: "pst_pref_device", expires_at: 0, gateway_base_url: "https://nakata.app/cli-v1" }, home);
		let url = "";
		let auth = "";
		let body: unknown;
		const result = await syncResearchPreferences(
			{ standard: true, enhanced: false },
			{
				home,
				fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
					url = String(input);
					auth = new Headers(init?.headers).get("authorization") ?? "";
					body = JSON.parse(String(init?.body ?? "{}"));
					return Response.json({ ok: true });
				}) as unknown as typeof fetch,
			},
		);
		expect(result.ok).toBe(true);
		expect(url).toBe("https://nakata.app/cli-v1/research/preferences");
		expect(auth).toBe("Bearer pst_pref_device");
		expect(body).toEqual({ standard: true, enhanced: false });
	} finally { rmSync(home, { recursive: true, force: true }); }
});
