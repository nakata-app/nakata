import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCommandRegistry } from "./index.ts";
import type { Command } from "./types.ts";

const ALIAS_METADATA: Record<
	string,
	{ baseName: string; customDescription?: boolean }
> = {
	branch: { baseName: "fork", customDescription: true },
	switch: { baseName: "resume", customDescription: true },
	conversation: { baseName: "resume", customDescription: true },
	r: { baseName: "resume", customDescription: true },
	crons: { baseName: "cron", customDescription: true },
	director: { baseName: "stylist", customDescription: false },
};

describe("buildCommandRegistry lazy builtin parity", () => {
	test("every registered lazy builtin matches its real module metadata", async () => {
		const registry = buildCommandRegistry();
		const indexSource = readFileSync(
			join(import.meta.dir, "index.ts"),
			"utf8",
		);
		const loaderMatches = [
			...indexSource.matchAll(
				/name:\s*"([^"]+)"[\s\S]*?import\("(\.\/builtin\/[^"]+)"\)\.then\(\(m\)\s*=>\s*m\.(\w+)\)/g,
			),
		];
		expect(loaderMatches.length).toBe(registry.all().length);

		for (const [, registeredName, relPath, exportName] of loaderMatches) {
			const lazyCmd = registry.get(registeredName);
			expect(lazyCmd).toBeDefined();
			const mod = (await import(join(import.meta.dir, relPath))) as Record<
				string,
				Command
			>;
			const realCmd = mod[exportName];
			expect(realCmd).toBeDefined();
			expect(lazyCmd?.type).toBe(realCmd.type);

			const aliasInfo = ALIAS_METADATA[registeredName];
			if (aliasInfo) {
				expect(realCmd.name).toBe(aliasInfo.baseName);
				if (!aliasInfo.customDescription) {
					expect(lazyCmd?.description).toBe(realCmd.description);
				}
			} else {
				expect(lazyCmd?.name).toBe(realCmd.name);
				expect(lazyCmd?.description).toBe(realCmd.description);
			}

			const lazyInteractive =
				lazyCmd?.type === "local" ? Boolean(lazyCmd.interactiveOnly) : false;
			const realInteractive =
				realCmd.type === "local" ? Boolean(realCmd.interactiveOnly) : false;
			expect(lazyInteractive).toBe(realInteractive);
		}
	});

	test("lazy command delegates execution cleanly to underlying module", async () => {
		const registry = buildCommandRegistry();
		const help = registry.get("help");
		expect(help?.type).toBe("local");
		if (!help || help.type !== "local") return;
		const res = await help.execute(
			{ args: ["help"], raw: "/help help" },
			{
				cwd: process.cwd(),
				sessionId: "test-session",
				sessionPath: "/tmp/test-session.jsonl",
				model: "test-model",
				settings: {},
				toolNames: [],
				commands: registry.infos(),
			},
		);
		expect(res.content).toContain("/help");
		expect(res.isError).toBeFalsy();
	});
});
