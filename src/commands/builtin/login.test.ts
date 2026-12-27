import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginCommand } from "./login.ts";

let home = "";
const realRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const realNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;

beforeEach(() => {
	home = mkdtempSync(join("/tmp", "svelka-login-status-"));
	// nakataEnv() prefers NAKATA_RUNTIME_HOME; an ambient operator value would
	// override this test's SVELKA_RUNTIME_HOME isolation.
	process.env.SVELKA_RUNTIME_HOME = home;
	process.env.NAKATA_RUNTIME_HOME = home;
});
afterEach(() => {
	if (realRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = realRuntimeHome;
	if (realNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = realNakataRuntimeHome;
	rmSync(home, { recursive: true, force: true });
});

function execute(args: string[]) {
	return loginCommand.execute(
		{ args, raw: `/login ${args.join(" ")}`.trimEnd() },
		{
			cwd: "/workspace",
			sessionId: "sess",
			sessionPath: "",
			model: "",
			settings: {},
			toolNames: [],
			commands: [],
		},
	);
}

function writeTokens(partial: Record<string, unknown>) {
	mkdirSync(join(home, ".svelka"), { recursive: true });
	writeFileSync(
		join(home, ".svelka", "auth.json"),
		JSON.stringify({ access_token: "tok", expires_at: 0, ...partial }),
		// loadTokens() rejects group/other-readable auth files; 0644 would
		// silently look like "signed out".
		{ mode: 0o600 },
	);
}

describe("/login status", () => {
	test("reports signed out when no tokens exist", async () => {
		const result = await execute(["status"]);
		const parsed = JSON.parse(result.content) as Record<string, unknown>;
		expect(parsed.signedIn).toBe(false);
		expect(parsed.expired).toBe(false);
		expect(parsed.expiresAt).toBeNull();
	});

	test("reports signed in for a valid unexpired token", async () => {
		writeTokens({ expires_at: Date.now() + 3_600_000 });
		const result = await execute(["status"]);
		const parsed = JSON.parse(result.content) as Record<string, unknown>;
		expect(parsed.signedIn).toBe(true);
		expect(parsed.expired).toBe(false);
	});

	test("reports expired for a token past its expiry", async () => {
		writeTokens({ expires_at: Date.now() - 60_000 });
		const result = await execute(["status"]);
		const parsed = JSON.parse(result.content) as Record<string, unknown>;
		expect(parsed.signedIn).toBe(true);
		expect(parsed.expired).toBe(true);
	});
});

describe("/login usage & Nakata Go model window", () => {
	test("reports signed-out error when running /login usage without tokens", async () => {
		const result = await execute(["usage"]);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("/login go");
	});

	test("fetches and formats 5h/weekly/monthly percentages from gateway /usage", async () => {
		writeTokens({
			access_token: "pst_go_test",
			expires_at: Date.now() + 3_600_000,
			gateway_base_url: "https://nakata.app/cli-v1",
		});
		const origFetch = globalThis.fetch;
		let calledUrl = "";
		let authHeader = "";
		globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
			calledUrl = String(url);
			authHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
			return new Response(
				JSON.stringify({
					plan: "coding",
					model: "deepseek-v4.1-flash",
					context_window: 1_048_576,
					windows: {
						five_hour: { pct: 12.5 },
						weekly: { pct: 28.0 },
						monthly: { pct: 14.0 },
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as typeof fetch;
		try {
			const result = await execute(["usage"]);
			expect(result.isError).toBeFalsy();
			expect(calledUrl).toBe("https://nakata.app/cli-v1/usage");
			expect(authHeader).toBe("Bearer pst_go_test");
			expect(result.content).toContain("Nakata Go (coding)");
			expect(result.content).toContain("1024k ctx");
			expect(result.content).toContain("12.5%");
			expect(result.content).toContain("28.0%");
			expect(result.content).toContain("14.0%");
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	test("resolves 1M contextWindow and 280k compactThreshold when signed into Nakata Go", async () => {
		const { resolveCompactionThreshold } = await import("../../agent/compaction.ts");
		const { resolveNakataGoModelWindow } = await import("../../auth/oauth.ts");
		writeTokens({
			access_token: "pst_go_test",
			expires_at: Date.now() + 3_600_000,
			gateway_base_url: "https://nakata.app/cli-v1",
		});
		expect(resolveNakataGoModelWindow("deepseek-v4.1-flash", "https://nakata.app/cli-v1")).toEqual({
			contextWindow: 1_048_576,
			compactThreshold: 280_000,
		});
		expect(resolveCompactionThreshold({ model: "deepseek-v4.1-flash", modelWindow: 1_048_576 })).toBe(280_000);
		expect(resolveNakataGoModelWindow("deepseek-v4.1-flash", "https://other.example/v1")).toBeUndefined();
	});
});
