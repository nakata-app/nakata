import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeHookSettings } from "./config.ts";
import { HookManager } from "./manager.ts";
import { matchesTool } from "./matcher.ts";
import { runHookCommand } from "./runner.ts";
import type { HookCommand } from "./types.ts";

const DEFAULT_OPTIONS = { cwd: tmpdir(), env: {} };
const OUTPUT_LIMIT = 10 * 1024 * 1024;

function command(command: string, timeout?: number): HookCommand {
	return { type: "command", command, timeout };
}

function quote(value: string): string {
	return "'" + value.replaceAll("'", "'\\''") + "'";
}

function bunCommand(script: string): string {
	return quote(process.execPath) + " -e " + quote(script);
}

describe("hook matchers", () => {
	for (const matcher of [
		"(a+)+b",
		"([a-z]+)*!",
		"(a|a)+$",
		"(.*x){20}",
		"(a)\\1",
		"a{101}",
		"a*a*b",
		"((a+))+b",
		"(?:a|ab){2}",
	]) {
		test("uses exact fallback for " + matcher, () => {
			const start = performance.now();
			expect(matchesTool(matcher, matcher)).toBe(true);
			expect(matchesTool(matcher, "aaaaaaaax")).toBe(false);
			expect(performance.now() - start).toBeLessThan(50);
		});
	}

	for (const matcher of [undefined, "", "*"]) {
		test("matches every name for " + String(matcher), () => {
			expect(matchesTool(matcher, "Bash")).toBe(true);
			expect(matchesTool(matcher, "")).toBe(true);
		});
	}

	test("retains anchored alternation", () => {
		expect(matchesTool("Edit|Write", "Edit")).toBe(true);
		expect(matchesTool("Edit|Write", "Write")).toBe(true);
		expect(matchesTool("Edit|Write", "NotebookEdit")).toBe(false);
	});

	test("retains suffix patterns and independent alternatives", () => {
		expect(matchesTool("Notebook.*", "Notebook")).toBe(true);
		expect(matchesTool("Notebook.*", "NotebookEdit")).toBe(true);
		expect(matchesTool("Read.*|Notebook.*", "ReadMany")).toBe(true);
		expect(matchesTool("Notebook.*", "OpenNotebook")).toBe(false);
	});

	test("retains exact names and simple grouped repetitions", () => {
		expect(matchesTool("Bash", "Bash")).toBe(true);
		expect(matchesTool("Bash", "bash")).toBe(false);
		expect(matchesTool("(?:ab){2,4}", "ababab")).toBe(true);
		expect(matchesTool("[+*?]+", "++?")).toBe(true);
	});

	test("invalid regexes and overlong matchers use exact equality", () => {
		const overlong = "x".repeat(257);
		expect(matchesTool("[", "[")).toBe(true);
		expect(matchesTool("[", "Anything")).toBe(false);
		expect(matchesTool(overlong, overlong)).toBe(true);
		expect(matchesTool(overlong, "x")).toBe(false);
	});

	test("the oldest matcher is evicted after more than 600 distinct entries", () => {
		const original = globalThis.RegExp;
		let firstCompilations = 0;
		globalThis.RegExp = new Proxy(original, {
			construct(target, args, newTarget) {
				if (args[0] === "^(?:CacheFixture0)$") firstCompilations++;
				return Reflect.construct(target, args, newTarget);
			},
		});
		try {
			for (let i = 0; i < 650; i++) {
				const name = "CacheFixture" + i;
				expect(matchesTool(name, name)).toBe(true);
			}
			expect(firstCompilations).toBe(1);
			expect(matchesTool("CacheFixture0", "CacheFixture0")).toBe(true);
			expect(firstCompilations).toBe(2);
			expect(matchesTool("CacheFixture0", "CacheFixture0")).toBe(true);
			expect(firstCompilations).toBe(2);
		} finally {
			globalThis.RegExp = original;
		}
	});
});

describe("hook settings", () => {
	for (const timeout of [Infinity, NaN, -5, 0, "100", null]) {
		test("warns and discards invalid timeout " + String(timeout), () => {
			const warnings: string[] = [];
			const settings = normalizeHookSettings(
				{ Stop: [{ ...command("printf ok"), timeout }] },
				(warning) => warnings.push(warning),
			);
			expect(settings.Stop?.[0]?.hooks[0]?.timeout).toBeUndefined();
			expect(settings.Stop?.[0]?.hooks[0]?.command).toBe("printf ok");
			expect(warnings).toEqual([
				expect.stringContaining("finite positive number"),
			]);
		});
	}

	test("caps a finite oversized timeout with a warning", () => {
		const warnings: string[] = [];
		const settings = normalizeHookSettings(
			{ Stop: [command("printf ok", 1e20)] },
			(warning) => warnings.push(warning),
		);
		expect(settings.Stop?.[0]?.hooks[0]?.timeout).toBe(600_000);
		expect(warnings).toEqual([expect.stringContaining("capped")]);
	});

	test("skips a NUL command while retaining sibling commands", () => {
		const warnings: string[] = [];
		const settings = normalizeHookSettings(
			{ Stop: [command("printf \0ignored"), command("printf ok")] },
			(warning) => warnings.push(warning),
		);
		expect(settings.Stop?.[0]?.hooks).toEqual([command("printf ok")]);
		expect(warnings).toEqual([expect.stringContaining("NUL byte")]);
	});

	test("warns on unknown events", () => {
		const warnings: string[] = [];
		expect(
			normalizeHookSettings({ Unknown: [command("true")] }, (warning) =>
				warnings.push(warning),
			),
		).toEqual({});
		expect(warnings).toEqual([
			expect.stringContaining("unknown hook event 'Unknown'"),
		]);
	});

	test("retains canonical and shorthand settings", () => {
		const canonical = [
			{ matcher: "Edit|Write", hooks: [command("true", 120)] },
		];
		const shorthand = [command("printf done", 240)];
		expect(
			normalizeHookSettings({ PreToolUse: canonical, Stop: shorthand }),
		).toEqual({
			PreToolUse: canonical,
			Stop: [{ hooks: shorthand }],
		});
	});
});

describe("hook runner", () => {
	const circular: Record<string, unknown> = {};
	circular["self"] = circular;
	const invalidInputs: [string, Record<string, unknown>][] = [
		["circular input", circular],
		["a BigInt", { count: 1n }],
		["an undefined serialization", { toJSON: () => undefined }],
	];

	for (const [label, input] of invalidInputs) {
		test("rejects " + label + " before spawning", async () => {
			const cwd = mkdtempSync(join(tmpdir(), "hook-no-spawn-"));
			try {
				const result = await runHookCommand(
					command("printf started > marker", 300),
					input,
					{ cwd, env: {} },
				);
				expect(result.spawnError).toBe("hook input is not JSON serializable");
				expect(result.exitCode).toBeNull();
				expect(result.timedOut).toBe(false);
				expect(existsSync(join(cwd, "marker"))).toBe(false);
			} finally {
				rmSync(cwd, { force: true, recursive: true });
			}
		});
	}

	for (const timeout of [undefined, Infinity, NaN, -5, 0, 1e20]) {
		test("runs a short command with timeout " + String(timeout), async () => {
			const result = await runHookCommand(
				command("/bin/sleep 0.04; printf ok", timeout),
				{},
				DEFAULT_OPTIONS,
			);
			expect(result.exitCode).toBe(0);
			expect(result.timedOut).toBe(false);
			expect(result.stdout).toBe("ok");
		});
	}

	test("rejects a NUL command passed directly to the runner", async () => {
		const result = await runHookCommand(
			command("printf \0"),
			{},
			DEFAULT_OPTIONS,
		);
		expect(result.spawnError).toContain("NUL byte");
	});

	test("a pre-aborted signal skips serialization and spawning", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "hook-abort-"));
		const controller = new AbortController();
		controller.abort();
		let serialized = false;
		try {
			const result = await runHookCommand(
				command("printf started > marker", 300),
				{
					toJSON: () => {
						serialized = true;
						return {};
					},
				},
				{ cwd, env: {}, signal: controller.signal },
			);
			expect(result.aborted).toBe(true);
			expect(result.spawnError).toBe("aborted before spawn");
			expect(serialized).toBe(false);
			expect(existsSync(join(cwd, "marker"))).toBe(false);
		} finally {
			rmSync(cwd, { force: true, recursive: true });
		}
	});

	test.skipIf(process.platform === "win32")(
		"timeout terminates the detached shell and its descendant",
		async () => {
			const result = await runHookCommand(
				command(
					'/bin/sleep 30 & descendant=$!; printf "%s %s" "$$" "$descendant"; wait "$descendant"',
					400,
				),
				{},
				DEFAULT_OPTIONS,
			);
			const pids = result.stdout.trim().split(" ").map(Number);
			const livePids = () =>
				pids.filter((pid) => {
					if (!Number.isInteger(pid) || pid <= 1) return false;
					const ps = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
						encoding: "utf8",
					});
					return ps.status === 0 && !ps.stdout.trim().startsWith("Z");
				});
			try {
				expect(result.timedOut).toBe(true);
				expect(result.exitCode).toBeNull();
				expect(pids).toHaveLength(2);
				expect(pids.every((pid) => Number.isInteger(pid) && pid > 1)).toBe(
					true,
				);
				for (let attempt = 0; attempt < 20 && livePids().length; attempt++)
					await Bun.sleep(10);
				expect(livePids()).toEqual([]);
			} finally {
				for (const pid of livePids()) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						/* already exited */
					}
				}
			}
		},
	);

	test("parses structured JSON after a complete output", async () => {
		const result = await runHookCommand(
			command('printf \'%s\' \'{"decision":"block","reason":"café"}\''),
			{},
			DEFAULT_OPTIONS,
		);
		expect(result.truncated).toBe(false);
		expect(result.json).toEqual({ decision: "block", reason: "café" });
	});

	test("stdout exactly at its byte limit preserves structured JSON", async () => {
		const result = await runHookCommand(
			command(
				bunCommand(
					'process.stdout.write(\'{"decision":"approve"}\'.padEnd(' +
						OUTPUT_LIMIT +
						"));",
				),
			),
			{},
			DEFAULT_OPTIONS,
		);
		expect(Buffer.byteLength(result.stdout)).toBe(OUTPUT_LIMIT);
		expect(result.truncated).toBe(false);
		expect(result.json).toEqual({ decision: "approve" });
	});

	test("one large stdout write is capped before decoding and suppresses JSON", async () => {
		const result = await runHookCommand(
			command(
				bunCommand(
					'process.stdout.write(\'{"decision":"approve"}\'.padEnd(' +
						OUTPUT_LIMIT +
						" - 1) + 'é');",
				),
			),
			{},
			DEFAULT_OPTIONS,
		);
		expect(result.truncated).toBe(true);
		expect(Buffer.byteLength(result.stdout)).toBe(OUTPUT_LIMIT - 1);
		expect(result.stdout.endsWith(" ")).toBe(true);
		expect(result.json).toBeUndefined();
	});

	test("stderr has an independent exact byte cap and suppresses structured stdout", async () => {
		const result = await runHookCommand(
			command(
				bunCommand(
					"process.stdout.write('{\"decision\":\"approve\"}'); process.stderr.write('x'.repeat(" +
						OUTPUT_LIMIT +
						" + 1234));",
				),
			),
			{},
			DEFAULT_OPTIONS,
		);
		expect(result.truncated).toBe(true);
		expect(Buffer.byteLength(result.stderr)).toBe(OUTPUT_LIMIT);
		expect(result.stdout).toBe('{"decision":"approve"}');
		expect(result.json).toBeUndefined();
	});
});

describe("hook manager metadata", () => {
	const metadata = {
		session_id: "real-session",
		transcript_path: "/real/transcript.jsonl",
		cwd: tmpdir(),
		hook_event_name: "UserPromptSubmit",
		peer_activity: "real-peer",
	};
	const manager = new HookManager({
		settings: {
			UserPromptSubmit: [
				{
					hooks: [
						command(
							bunCommand(
								"process.stdout.write(JSON.stringify({hookSpecificOutput:{additionalContext:await Bun.stdin.text()}}));",
							),
						),
					],
				},
			],
		},
		cwd: metadata.cwd,
		env: { SVELKA_PEER_ACTIVITY: metadata.peer_activity },
		sessionId: metadata.session_id,
		transcriptPath: metadata.transcript_path,
	});

	for (const key of Object.keys(metadata)) {
		test("the hook process receives authoritative " + key, async () => {
			const outcome = await manager.run("UserPromptSubmit", {
				[key]: "spoofed",
				prompt: "original prompt",
			});
			expect(JSON.parse(outcome.additionalContext ?? "null")).toEqual({
				...metadata,
				prompt: "original prompt",
			});
		});
	}

	test("a payload root serializer cannot replace the hook envelope", async () => {
		const outcome = await manager.run("UserPromptSubmit", {
			toJSON: () => ({ session_id: "spoofed" }),
		});
		expect(JSON.parse(outcome.additionalContext ?? "null")).toEqual(metadata);
	});
});
