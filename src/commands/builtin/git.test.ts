import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCommand } from "./git.ts";
import type { CommandContext } from "../types.ts";

function ctx(): CommandContext {
	return { cwd: mkdtempSync(join(tmpdir(), "git-cmd-")) } as unknown as CommandContext;
}

async function run(args: string[]) {
	return gitCommand.execute({ args } as Parameters<typeof gitCommand.execute>[0], ctx());
}

describe("git command read-only guard", () => {
	test("rejects --output on read-only subcommands", async () => {
		for (const args of [
			["log", "--output=/tmp/evil"],
			["diff", "--output", "/tmp/evil"],
			["show", "--output=/tmp/evil"],
		]) {
			const r = await run(args);
			expect(r.isError).toBe(true);
			expect(r.content).toContain("--output");
		}
	});

	test("rejects --ext-diff", async () => {
		const r = await run(["diff", "--ext-diff"]);
		expect(r.isError).toBe(true);
		expect(r.content).toContain("--ext-diff");
	});

	test("rejects mutating branch flags", async () => {
		for (const args of [
			["branch", "-D", "main"],
			["branch", "--delete", "x"],
			["branch", "-m", "a", "b"],
			["branch", "-aD", "x"],
		]) {
			const r = await run(args);
			expect(r.isError).toBe(true);
			expect(r.content).toContain("not allowed");
		}
	});

	test("rejects mutating remote sub-subcommands", async () => {
		for (const args of [
			["remote", "add", "x", "https://example.com/x.git"],
			["remote", "remove", "origin"],
			["remote", "set-url", "origin", "https://example.com/y.git"],
		]) {
			const r = await run(args);
			expect(r.isError).toBe(true);
			expect(r.content).toContain("not allowed");
		}
	});

	test("lets read-only branch/remote flags through the guard", async () => {
		expect((await run(["branch", "-a"])).content).not.toContain("not allowed");
		expect((await run(["remote", "-v"])).content).not.toContain("not allowed");
		expect((await run(["diff"])).content).not.toContain("not allowed");
	});
});
