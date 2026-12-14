import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayCore } from "./core.ts";
import { loadTelegramOffset, runTelegramPoll } from "./telegram-poll.ts";

const unusedCore = {} as GatewayCore;

test("Telegram polling fails closed when allowFrom is empty", async () => {
	const dir = mkdtempSync(join(tmpdir(), "telegram-poll-private-"));
	try {
		await expect(
			runTelegramPoll(
				unusedCore,
				{
					token: "token",
					profile: "default",
					allowFrom: [],
					statePath: join(dir, "offset.json"),
				},
				{ maxIterations: 0 },
			),
		).rejects.toThrow("requires a non-empty allowFrom list");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Telegram public mode requires an explicit flag and can start with no allowlist", async () => {
	const dir = mkdtempSync(join(tmpdir(), "telegram-poll-public-"));
	try {
		await expect(
			runTelegramPoll(
				unusedCore,
				{
					token: "token",
					profile: "default",
					allowFrom: [],
					allowPublic: true,
					statePath: join(dir, "offset.json"),
				},
				{ maxIterations: 0 },
			),
		).resolves.toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("corrupt or forged Telegram offset state is rejected instead of replaying from zero", () => {
	const dir = mkdtempSync(join(tmpdir(), "telegram-offset-invalid-"));
	const malformed = join(dir, "malformed.json");
	const forged = join(dir, "forged.json");
	writeFileSync(malformed, "{oops");
	writeFileSync(forged, JSON.stringify({ offset: -5 }));
	try {
		expect(() => loadTelegramOffset(malformed)).toThrow("cannot parse Telegram offset state");
		expect(() => loadTelegramOffset(forged)).toThrow("has invalid offset");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
