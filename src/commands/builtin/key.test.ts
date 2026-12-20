import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { keyCommand } from "./key.ts";

let home = "";
const realRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const realNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
const originalFetch = globalThis.fetch;

beforeEach(() => {
	home = mkdtempSync(join("/tmp", "svelka-key-cmd-"));
	process.env.SVELKA_RUNTIME_HOME = home;
	process.env.NAKATA_RUNTIME_HOME = home;
});
afterEach(() => {
	if (realRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = realRuntimeHome;
	if (realNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = realNakataRuntimeHome;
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

describe("/key <provider> <apikey>", () => {
	test("saves the key locally only; no network call is made", async () => {
		let called = false;
		globalThis.fetch = (async () => {
			called = true;
			return Response.json({ ok: true });
		}) as unknown as typeof fetch;
		const result = await execute(["ollama", "ol-secret"]);
		expect(result.isError).toBeFalsy();
		expect(result.content).toContain("Saved BYOK key for ollama");
		expect(result.content).not.toContain("ol-secret");
		expect(called).toBe(false);
		const stored = JSON.parse(
			readFileSync(join(home, ".svelka", "keys.json"), "utf8"),
		);
		expect(stored.providers.ollama).toEqual(["ol-secret"]);
	});

	test("removes a stored provider key", async () => {
		await execute(["ollama", "ol-secret"]);
		const removed = await execute(["remove", "ollama"]);
		expect(removed.isError).toBeFalsy();
		expect(removed.content).toContain("Removed stored keys for ollama");
	});
});
