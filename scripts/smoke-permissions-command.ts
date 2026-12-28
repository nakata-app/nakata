#!/usr/bin/env bun
// Smoke test for src/commands/builtin/permissions.ts: the /permissions command
// that renders the active permission mode + allow/deny/rule set. execute() is
// pure given its CommandContext (no disk/network), so it runs directly with a
// hand-built ctx. 0 coverage before this. Every pinned value was captured with a
// bun probe first, then frozen. Pins: mode falls back to "default"; allow/deny
// render "(none)" when empty; ctx.permissions is preferred over
// settings.permissions; path/shell/tool rule sections appear only when non-empty
// and uppercase their behavior; the edit-hint footer is always present. Plus a
// DRIFT GUARD: the command's "always-permitted" list must stay in sync with
// ALWAYS_PERMITTED_TOOLS in permission/engine.ts (the source comment promises a
// smoke test keeps them aligned).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { permissionsCommand } from "../src/commands/builtin/permissions.ts";
import type { CommandContext, CommandInput } from "../src/commands/types.ts";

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

const INPUT: CommandInput = { args: [], raw: "/permissions" };
function ctx(overrides: Partial<CommandContext>): CommandContext {
	return {
		cwd: "/x",
		sessionId: "s",
		sessionPath: "/x/s",
		model: "m",
		settings: {},
		toolNames: [],
		commands: [],
		...overrides,
	};
}
const run = async (overrides: Partial<CommandContext>): Promise<string> =>
	(await permissionsCommand.execute(INPUT, ctx(overrides))).content;
// pull the "  key:" / "  always-permitted..." style line
const line = (content: string, needle: string): string =>
	content.split("\n").find((l) => l.includes(needle)) ?? "";

async function main(): Promise<void> {
	// ── empty ctx: defaults + "(none)" fallbacks + footer, no rule sections ──
	{
		const out = await run({});
		check("title line present", out.startsWith("Nakata permissions"));
		check("mode defaults to 'default' when unset", line(out, "mode:").trim() === "mode:   default");
		check("empty allow renders (none)", /  allow:\n {4}\(none\)/.test(out));
		check("empty deny renders (none)", out.includes("deny (absolute") && out.includes("    (none)"));
		check("no 'path rules:' section when there are none", !out.includes("path rules:"));
		check("no 'shell rules:' section when there are none", !out.includes("shell rules:"));
		check("no 'tool rules:' section when there are none", !out.includes("tool rules:"));
		check("edit-hint footer is always present", out.includes("edit: .svelka/settings.json") && out.includes("--permission-mode"));
	}

	// ── full ctx.permissions: mode, allow/deny lists, all three rule kinds ────
	{
		const out = await run({
			permissions: {
				mode: "acceptEdits",
				allow: ["Bash(git*)", "Edit"],
				deny: ["Bash(rm*)"],
				rules: {
					pathRules: [{ behavior: "allow", toolType: "edit", pattern: "src/**" }],
					shellRules: [{ behavior: "deny", content: "curl" }],
					toolRules: [{ behavior: "ask", toolName: "WebFetch" }],
				},
			},
		});
		check("mode reflects ctx.permissions.mode", line(out, "mode:").trim() === "mode:   acceptEdits");
		check("allow list renders every entry indented", out.includes("    Bash(git*)") && out.includes("    Edit"));
		check("deny list renders its entry", out.includes("    Bash(rm*)"));
		check("path rule uppercases behavior + shows toolType/pattern", line(out, "ALLOW edit src/**").trim() === "ALLOW edit src/**");
		check("shell rule uppercases behavior + shows content", line(out, "DENY curl").trim() === "DENY curl");
		check("tool rule uppercases behavior + shows tool name", line(out, "ASK WebFetch").trim() === "ASK WebFetch");
	}

	// ── precedence: ctx.permissions wins over settings.permissions ───────────
	{
		const out = await run({
			permissions: { mode: "plan", allow: ["Read"] },
			settings: { permissions: { mode: "bypassPermissions", allow: ["Bash"] } },
		});
		check("ctx.permissions takes precedence over settings.permissions", line(out, "mode:").trim() === "mode:   plan" && out.includes("    Read") && !out.includes("    Bash\n"));
	}

	// ── fallback: settings.permissions used when ctx.permissions is absent ────
	{
		const out = await run({ settings: { permissions: { mode: "plan", allow: ["Read"] } } });
		check("falls back to settings.permissions when ctx.permissions missing", line(out, "mode:").trim() === "mode:   plan" && out.includes("    Read"));
	}

	// ── empty rules object yields no rule sections ───────────────────────────
	{
		const out = await run({ permissions: { mode: "default", rules: { pathRules: [], shellRules: [], toolRules: [] } } });
		check("empty rule arrays produce no rule sections", !out.includes("path rules:") && !out.includes("shell rules:") && !out.includes("tool rules:"));
	}

	// ── DRIFT GUARD: always-permitted list == engine ALWAYS_PERMITTED_TOOLS ──
	{
		const out = await run({});
		const apLine = line(out, "always-permitted (read-only):");
		const fromCommand = apLine
			.split("always-permitted (read-only):")[1]!
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		check("command lists the expected 8 always-permitted tools", fromCommand.join(",") === "Read,Glob,Grep,LS,WebSearch,TodoWrite,Schedule,AskUserQuestion");

		const engineSrc = readFileSync(join(import.meta.dir, "../src/permission/engine.ts"), "utf8");
		const setBlock = engineSrc.split("ALWAYS_PERMITTED_TOOLS = new Set([")[1]?.split("])")[0] ?? "";
		const fromEngine = [...setBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
		check("engine ALWAYS_PERMITTED_TOOLS parsed (non-empty)", fromEngine.length > 0);
		check("DRIFT GUARD: command list matches engine set (order-independent)", new Set(fromCommand).size === new Set(fromEngine).size && fromEngine.every((t) => fromCommand.includes(t)));
	}

	console.error(`\nsmoke-permissions-command: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
