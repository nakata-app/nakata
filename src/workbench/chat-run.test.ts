import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { runChatPrompt } from "./chat-run.ts";

// A tiny fake child process: emits scripted stdout/stderr then exits.
function fakeSpawn(opts: { out?: string; err?: string; code?: number }) {
	const calls: { cmd: string; args: string[]; cwd?: string }[] = [];
	const spawn = ((cmd: string, args: string[], options: { cwd?: string }) => {
		calls.push({ cmd, args, cwd: options?.cwd });
		const child = new EventEmitter() as EventEmitter & {
			stdout: EventEmitter;
			stderr: EventEmitter;
		};
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		queueMicrotask(() => {
			if (opts.out) child.stdout.emit("data", Buffer.from(opts.out));
			if (opts.err) child.stderr.emit("data", Buffer.from(opts.err));
			child.emit("exit", opts.code ?? 0);
		});
		return child;
	}) as unknown as typeof import("node:child_process").spawn;
	return { spawn, calls };
}

describe("runChatPrompt", () => {
	test("returns the assistant stdout on success and passes -p argv (no shell)", async () => {
		const { spawn, calls } = fakeSpawn({ out: "the answer\n", code: 0 });
		const res = await runChatPrompt("/work", "hello there", { spawn, entry: "svelka" });
		expect(res.ok).toBe(true);
		expect(res.reply).toBe("the answer");
		expect(res.exitCode).toBe(0);
		// argv form, prompt passed as a single arg — never interpolated into a shell.
		expect(calls[0]!.args).toEqual(["-p", "hello there"]);
		expect(calls[0]!.cwd).toBe("/work");
	});

	test("empty prompt is rejected without spawning", async () => {
		const { spawn, calls } = fakeSpawn({ out: "x" });
		const res = await runChatPrompt("/work", "   ", { spawn, entry: "svelka" });
		expect(res.ok).toBe(false);
		expect(res.reply).toContain("empty");
		expect(calls).toHaveLength(0);
	});

	test("non-zero exit surfaces as not-ok with stderr fallback", async () => {
		const { spawn } = fakeSpawn({ err: "boom", code: 1 });
		const res = await runChatPrompt("/work", "do it", { spawn, entry: "svelka" });
		expect(res.ok).toBe(false);
		expect(res.reply).toBe("boom");
		expect(res.exitCode).toBe(1);
	});
});
