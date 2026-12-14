#!/usr/bin/env bun
import { statusCommand } from "../src/commands/builtin/status.ts";
import type { CommandContext, CommandInput } from "../src/commands/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const ctx: CommandContext = {
	cwd: "/wd", sessionId: "sid", sessionPath: "/wd/sid.jsonl", model: "gpt-4o",
	settings: {}, permissions: { mode: "acceptEdits" }, toolNames: ["A", "B"],
	commands: [{ name: "x", description: "", type: "local" }],
};
const input: CommandInput = { args: [], raw: "/status" };
delete process.env.OPENAI_API_KEY;
const out = (await statusCommand.execute(input, ctx)).content;

check("top border and version title", /^╭─+╮\n│ >_ Nakata \(v\d+\.\d+\.\d+\)/.test(out));
check("model", out.includes("Model:                gpt-4o"));
check("provider and real key state", out.includes("Provider:             openai (openai wire, key MISSING (OPENAI_API_KEY))"));
check("directory", out.includes("Directory:            /wd"));
check("effective permissions", out.includes("Permissions:          acceptEdits"));
check("tool and command counts", out.includes("Tools / commands:     2 / 1"));
check("session id", out.includes("Session:              sid"));
check("context", out.includes("Context window:       100% left (0K used / 110K)"));
// e8d59b87 removed the dead "Rate limits" line from /status output. The box
// must NOT resurrect fabricated rate-limit data, so pin its absence.
check("rate limits are not fabricated", !out.includes("Rate limits:"));
check("bottom border", /╰─+╯$/.test(out));
check("all box rows have equal width", new Set(out.split("\n").map((line) => [...line].length)).size === 1);

console.error(`\nsmoke-status-command: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
