#!/usr/bin/env bun
// Smoke tests for src/commands/builtin/terminal-setup.ts
// TUI-only stub: execute() returns a descriptive message in headless.

import { diagnoseTerminal, terminalSetupCommand } from "../src/commands/builtin/terminal-setup.ts";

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

const FAKE_CTX = {
	cwd: "/tmp",
	sessionId: "12345678-1234-4234-8234-cafe00000002",
	sessionPath: "/tmp/sess.jsonl",
	model: "test",
	settings: {},
	toolNames: [] as string[],
	commands: [] as { name: string; description: string; type: "prompt" | "local" | "jsx" }[],
};

// metadata checks
check("name: terminal-setup",        terminalSetupCommand.name === "terminal-setup");
check("type: local",                 terminalSetupCommand.type === "local");
check("interactiveOnly: true",       terminalSetupCommand.interactiveOnly === true);
check("description non-empty",       terminalSetupCommand.description.length > 0);

const diag = diagnoseTerminal({ TERM_PROGRAM: "iTerm.app", TERM: "xterm-256color", COLORTERM: "truecolor", TMUX: "yes", SSH_CONNECTION: "yes" }, true);
check("diagnostics: terminal + truecolor", diag.includes("Terminal: iTerm.app") && diag.includes("Colour: truecolor"));
check("diagnostics: tmux + SSH", diag.includes("Multiplexer: tmux") && diag.includes("SSH: yes"));
check("diagnostics: actionable tmux note", diag.includes("allow-passthrough"));

// execute: returns the real current-terminal report
const r = await terminalSetupCommand.execute({ args: [], raw: "/terminal-setup" }, FAKE_CTX);
check("content: is a string",        typeof r.content === "string");
check("content: non-empty",          r.content.length > 0);
check("content: contains diagnostics", r.content.includes("Terminal:") && r.content.includes("Colour:"));
check("content: no isError",         !r.isError);

// idempotent: same result on repeated calls
const r2 = await terminalSetupCommand.execute({ args: ["extra"], raw: "/terminal-setup extra" }, FAKE_CTX);
check("idempotent: same content",    r.content === r2.content);

console.error(`\nsmoke-terminal-setup: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
