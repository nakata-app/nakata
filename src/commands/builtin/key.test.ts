// /key: local-only BYOK save is unchanged; --account is an EXPLICIT, separate
// opt-in that additionally provisions the key to the account gateway.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { saveTokens } from "../../auth/store.ts";
import { keyCommand } from "./key.ts";

let home = "";
const realRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const originalFetch = globalThis.fetch;

beforeEach(() => {
	home = mkdtempSync(join("/tmp", "svelka-key-cmd-"));
	process.env.SVELKA_RUNTIME_HOME = home;
});
afterEach(() => {
	if (realRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = realRuntimeHome;
	rmSync(home, { recursive: true, force: true });
	globalThis.fetch = originalFetch;
});

function execute(args: string[]) {
	return keyCommand.execute(
		{ args, raw: `/key ${args.join(" ")}`.trimEnd() },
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

describe("/key <provider> <apikey> (no --account)", () => {
	test("saves the key locally only; no network call is made", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return Response.json({ ok: true });
		}) as unknown as typeof fetch;
		const result = await execute(["ollama", "ol-secret"]);
		expect(result.isError).toBeFalsy();
		expect(result.content).toContain("Saved BYOK key for ollama");
		expect(result.content).not.toContain("Account-managed");
		expect(called).toBe(false);
	});
});

describe("/key <provider> <apikey> --account", () => {
	test("requires being signed in: no network call, key still saved LOCALLY, error surfaced", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return Response.json({ ok: true });
		}) as unknown as typeof fetch;
		const result = await execute(["ollama", "ol-secret", "--account"]);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("FAILED");
		expect(called).toBe(false);
		// Local BYOK behavior is preserved even when account provisioning fails.
		const stored = JSON.parse(
			readFileSync(join(home, ".svelka", "keys.json"), "utf8"),
		);
		expect(stored.providers.ollama).toEqual(["ol-secret"]);
	});

	test("signed in + gateway ok:true → reports account-managed, and the raw key is never echoed back", async () => {
		saveTokens({ access_token: "pst_device_bearer", expires_at: 0 }, home);
		let seenBody: Record<string, unknown> = {};
		globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
			seenBody = JSON.parse(String(init?.body));
			return Response.json({ ok: true });
		}) as unknown as typeof fetch;
		const result = await execute(["ollama", "ol-secret-999", "--account"]);
		expect(result.isError).toBeFalsy();
		expect(result.content).toContain("Account-managed");
		expect(seenBody).toMatchObject({ provider: "ollama", api_key: "ol-secret-999" });
		// The command's own OUTPUT never echoes the raw secret back to the user.
		expect(result.content).not.toContain("ol-secret-999");
	});

	test("signed in + gateway rejects (e.g. plan restriction) → explicit failure, local key still saved", async () => {
		saveTokens({ access_token: "pst_device_bearer", expires_at: 0 }, home);
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: { message: "not entitled" } }), {
				status: 403,
			})) as unknown as typeof fetch;
		const result = await execute(["ollama", "ol-secret", "--account"]);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("not entitled");
		const stored = JSON.parse(
			readFileSync(join(home, ".svelka", "keys.json"), "utf8"),
		);
		expect(stored.providers.ollama).toEqual(["ol-secret"]);
	});

	test("missing apikey with --account shows the --account usage form", async () => {
		const result = await execute(["ollama", "--account"]);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("--account");
	});
});
