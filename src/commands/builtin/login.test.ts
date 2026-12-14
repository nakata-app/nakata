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
