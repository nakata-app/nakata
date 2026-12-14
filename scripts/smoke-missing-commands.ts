// Smoke test for the missing-commands suite: /fast /effort /cd /add-dir.
// No provider / no network. Verifies registry wiring + honest behaviour
// (placeholders still validate input and return clear messages, never fake
// a state change). /context is pre-existing (a PromptCommand) and untouched;
// we only assert it stays registered.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchResult } from "../src/commands/dispatch.ts";
import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import { parseSlashCommand } from "../src/commands/parser.ts";
import type { CommandContext } from "../src/commands/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function ctx(): CommandContext {
	return {
		cwd: "/tmp",
		sessionId: "smoke",
		sessionPath: "/tmp/smoke.jsonl",
		model: "deepseek-v4-pro",
		settings: {},
		toolNames: ["Read"],
		commands: [],
	};
}

async function disp(
	reg: ReturnType<typeof buildCommandRegistry>,
	line: string,
): Promise<DispatchResult> {
	const p = parseSlashCommand(line);
	return dispatchCommand(reg, p!.name, p!.args, p!.raw, ctx());
}

async function main(): Promise<void> {
	const reg = buildCommandRegistry();

	// A path that EXISTS but is a regular FILE (not a directory). /cd and /add-dir
	// both guard with `!existsSync(dir) || !statSync(dir).isDirectory()`. Every other
	// case below passes a NONEXISTENT path, which short-circuits on the first operand,
	// so the second half (a file masquerading as a directory target) stayed unhit.
	const fileRoot = mkdtempSync(join(tmpdir(), "svelka-cmd-file-"));
	const notADir = join(fileRoot, "a-file.txt");
	writeFileSync(notADir, "x", "utf8");

	// ── (i) all new commands registered ─────────────────────────────────────
	console.error("[i] registry wiring");
	for (const n of ["fast", "effort", "cd", "add-dir"]) {
		check(`/${n} registered`, reg.has(n));
	}
	check("/context still registered (pre-existing, untouched)", reg.has("context"));

	// ── (a) /fast ───────────────────────────────────────────────────────────
	console.error("[a] /fast");
	{
		const r = await disp(reg, "/fast");
		check(
			"a: /fast honest message (points to /model)",
			r.kind === "local" && r.content.includes("/model"),
		);
	}

	// ── (b,c,d) /effort ─────────────────────────────────────────────────────
	console.error("[b-d] /effort");
	{
		const r = await disp(reg, "/effort");
		check("b: /effort empty shows current level (medium)", r.kind === "local" && /medium/.test(r.content));
	}
	{
		const r = await disp(reg, "/effort low");
		check("c: /effort low reports low, not an error", r.kind === "local" && r.content.includes("low") && r.isError !== true);
	}
	{
		const r = await disp(reg, "/effort turbo");
		check("d: /effort invalid level is an error", r.kind === "local" && r.isError === true);
	}

	// ── (e,f) /cd ───────────────────────────────────────────────────────────
	console.error("[e-f] /cd");
	{
		const r = await disp(reg, "/cd");
		check("e: /cd no args is an error", r.kind === "local" && r.isError === true);
	}
	{
		const r = await disp(reg, "/cd /no-such-dir-xyz-9999");
		check("f: /cd invalid directory is an error", r.kind === "local" && r.isError === true);
	}
	{
		const r = await disp(reg, "/cd /tmp");
		check("/cd valid directory is honest (no error, names cwd)", r.kind === "local" && r.isError !== true);
	}
	{
		const r = await disp(reg, `/cd ${notADir}`);
		check("/cd a file path (exists but not a directory) is an error", r.kind === "local" && r.isError === true && r.content.startsWith("Directory not found:"));
	}

	// ── (g) /context pre-existing ───────────────────────────────────────────
	console.error("[g] /context (pre-existing)");
	check("g: /context is a prompt command, left untouched", reg.get("context")?.type === "prompt");

	// ── (h) /add-dir ────────────────────────────────────────────────────────
	console.error("[h] /add-dir");
	{
		const r = await disp(reg, "/add-dir");
		check("h: /add-dir no args is an error", r.kind === "local" && r.isError === true);
	}
	{
		const r = await disp(reg, "/add-dir /no-such-dir-xyz-9999");
		check("/add-dir invalid directory is an error", r.kind === "local" && r.isError === true);
	}
	{
		const r = await disp(reg, "/add-dir /tmp");
		check("/add-dir valid directory is honest (no error)", r.kind === "local" && r.isError !== true);
	}
	{
		const r = await disp(reg, `/add-dir ${notADir}`);
		check("/add-dir a file path (exists but not a directory) is an error", r.kind === "local" && r.isError === true && r.content.startsWith("Directory not found:"));
	}

	rmSync(fileRoot, { recursive: true, force: true });

	// ── (j) /thinking ───────────────────────────────────────────────────────
	// Same placeholder-with-validation shape as /effort: no arg shows usage, the
	// on/off aliases (SHOW={on,show,1}, HIDE={off,hide,0}) are matched after a
	// trim().toLowerCase(), and any other value is a clean isError. Pure (no fs/env);
	// the real fold state lives in the TUI, this entry only answers honestly.
	console.error("[j] /thinking");
	{
		const r = await disp(reg, "/thinking");
		check("j1: /thinking empty shows usage, not an error", r.kind === "local" && r.isError !== true && r.content.includes("Usage: /thinking on | off"));
	}
	const thinkOn = await disp(reg, "/thinking on");
	check("j2: /thinking on reports shown, not an error", thinkOn.kind === "local" && thinkOn.isError !== true && thinkOn.content === "Thinking blocks shown (TUI).");
	{
		const r = await disp(reg, "/thinking SHOW");
		check("j3: an uppercase alias normalizes to the same as on (trim+lowercase+Set)", r.kind === "local" && thinkOn.kind === "local" && r.content === thinkOn.content);
	}
	{
		const r = await disp(reg, "/thinking off");
		check("j4: /thinking off reports hidden, not an error", r.kind === "local" && r.isError !== true && r.content.includes("hidden"));
	}
	{
		const r = await disp(reg, "/thinking maybe");
		check("j5: an invalid value is an isError 'Invalid value', no throw", r.kind === "local" && r.isError === true && r.content.startsWith('Invalid value: "maybe"'));
	}

	console.error(`\n[missing-commands] ${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
