#!/usr/bin/env bun
// Smoke test: the SlashCommand tool's model-facing allow-list GATE. The model may
// only run /help, /status, /model; user-only/state-mutating commands (/login,
// /config, /exit, /clear, /compact, /init) must be rejected. This security gate
// had only a live /status check, no hermetic test. Deterministic (mock dispatch).

import { slashCommandTool } from "../src/tools/slash-command.ts";
import type { ToolContext } from "../src/tools/types.ts";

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

function baseCtx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}

async function main(): Promise<void> {
	// ── input + gate (no dispatch wired needed: the gate runs first) ───────────
	check("empty command errors", Boolean((await slashCommandTool.execute({ command: "" }, baseCtx())).isError));
	for (const blocked of ["login", "config", "exit", "clear", "compact", "init", "logout", "doctor", "totally-unknown"]) {
		const r = await slashCommandTool.execute({ command: blocked }, baseCtx());
		check(`blocks model-invocation of /${blocked}`, Boolean(r.isError) && r.content.includes("not available"));
	}

	// ── allowed commands delegate to ctx.runSlashCommand ────────────────────────
	{
		let captured: { name?: string; args?: string[] } = {};
		const ctx: ToolContext = {
			...baseCtx(),
			runSlashCommand: async (name: string, args: string[]) => {
				captured = { name, args };
				return { content: `ran:${name}:${args.join(",")}` };
			},
		};
		for (const allowed of ["help", "status", "model"]) {
			const r = await slashCommandTool.execute({ command: allowed }, ctx);
			check(`allows /${allowed} and delegates`, !r.isError && r.content === `ran:${allowed}:`);
		}
		// leading slash is stripped
		const r2 = await slashCommandTool.execute({ command: "/status" }, ctx);
		check("strips a leading slash before the allow-list check", !r2.isError && captured.name === "status");
		// args are forwarded
		await slashCommandTool.execute({ command: "model", args: ["deepseek-v4-pro"] }, ctx);
		check("forwards args to the dispatcher", captured.args?.[0] === "deepseek-v4-pro");
	}

	// ── allowed but dispatch not wired ─────────────────────────────────────────
	{
		const r = await slashCommandTool.execute({ command: "status" }, baseCtx());
		check("allowed command without a wired dispatcher errors", Boolean(r.isError) && r.content.includes("not wired"));
	}

	console.error(`\nsmoke-slashcommand: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
