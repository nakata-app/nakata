// Smoke test for the slash-command subsystem (no provider / no network):
// parser, registry, dispatch, and the Tier-1 builtins.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD_RULES, DESIGN_RULES } from "../src/commands/builtin/design.ts";
import { parseInterval } from "../src/commands/builtin/loop.ts";
import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import { parseSlashCommand } from "../src/commands/parser.ts";
import { CommandRegistry } from "../src/commands/registry.ts";
import type { CommandContext } from "../src/commands/types.ts";
import {
	appendMessage,
	createSession,
	listSessions,
	readSession,
} from "../src/session/store.ts";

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

function ctxWith(cwd: string, registry: CommandRegistry): CommandContext {
	return {
		cwd,
		sessionId: "smoke",
		sessionPath: "/tmp/smoke.jsonl",
		model: "deepseek-v4-pro",
		settings: {},
		toolNames: ["Read", "Bash", "Glob"],
		commands: registry.infos(),
	};
}

async function main(): Promise<void> {
	// ── 1. parser ──────────────────────────────────────────────────────────────
	console.error("[1] parseSlashCommand");
	check("'/help' → name help, no args", (() => {
		const p = parseSlashCommand("/help");
		return p?.name === "help" && p.args.length === 0;
	})());
	check("'/model gpt-4o x' → args [gpt-4o, x]", (() => {
		const p = parseSlashCommand("/model gpt-4o x");
		return p?.name === "model" && p.args.join(",") === "gpt-4o,x";
	})());
	check("leading whitespace tolerated", parseSlashCommand("   /status  ")?.name === "status");
	check("hyphenated command parses (the caught bug)", parseSlashCommand("/terminal-setup")?.name === "terminal-setup");
	check("'/release-notes' parses", parseSlashCommand("/release-notes")?.name === "release-notes");
	check("non-command → null", parseSlashCommand("hello world") === null);
	check("double-quoted arg stays one token", (() => {
		const p = parseSlashCommand('/model "gpt 4o legacy"');
		return p?.args.length === 1 && p.args[0] === "gpt 4o legacy";
	})());
	check("single-quoted arg + a bare arg", (() => {
		const p = parseSlashCommand("/x 'a b' c");
		return p?.args.join("|") === "a b|c";
	})());
	check("'/' alone → null", parseSlashCommand("/") === null);
	check("'/123abc' (digit start) → null", parseSlashCommand("/123abc") === null);
	check("'not /help' → null", parseSlashCommand("not /help") === null);
	// tokenizeArgs edge cases the happy-path checks above never reach. An
	// UNTERMINATED quote has no closing delimiter, so the quote alternatives miss
	// and the bare-token fallback (\S+) takes it, keeping the quote char and
	// splitting on whitespace. A regression to a stripping tokenizer would
	// silently change the parsed args.
	check("an unterminated quote degrades to whitespace-split, keeping the quote char", (() => {
		const p = parseSlashCommand('/model "gpt 4o');
		return p?.args.join("|") === '"gpt|4o';
	})());
	// An empty quoted string is a real, intentional argument and must survive as
	// "" rather than being dropped (capture group [1]/[2] is "", not undefined).
	check("an empty quoted arg is preserved as one empty-string token", (() => {
		const p = parseSlashCommand('/x ""');
		return p?.args.length === 1 && p.args[0] === "";
	})());
	// Mixed quoting: the other quote char inside a quoted run is literal content,
	// not a delimiter (apostrophe inside double quotes; double quotes inside single).
	check("the other quote char inside a quoted run is literal", (() => {
		const a = parseSlashCommand('/x "it\'s fine"');
		const b = parseSlashCommand("/x 'say \"hi\"'");
		return a?.args[0] === "it's fine" && b?.args[0] === 'say "hi"';
	})());
	// COMMAND_RE captures args with [\s\S]* (not .*), so an argument span crossing
	// a newline is kept and then tokenised; a regression to .* would truncate at
	// the first newline. Tabs/runs of spaces collapse like any whitespace.
	check("args spanning a newline/tab are captured and split on whitespace", (() => {
		const p = parseSlashCommand("/x a\n\tb   c");
		return p?.args.join("|") === "a|b|c";
	})());
	// raw is the trimmed source line (surrounding whitespace stripped, inner kept).
	check("raw is the trimmed original command line", parseSlashCommand("   /help foo  ")?.raw === "/help foo");
	// The name accepts uppercase (regex anchor is [A-Za-z], not just [a-z]).
	check("an uppercase command name parses", parseSlashCommand("/UPPER x")?.name === "UPPER");

	// ── 2. registry ────────────────────────────────────────────────────────────
	console.error("[2] CommandRegistry + buildCommandRegistry");
	const reg = buildCommandRegistry();
	const names = reg.all().map((c) => c.name).sort();
	check("builtin set present", ["clear", "compact", "exit", "help", "init", "model", "status"].every((n) => names.includes(n)));
	check("has('help')", reg.has("help"));
	check("get('nope') undefined", reg.get("nope") === undefined);
	check("infos() length matches", reg.infos().length === reg.all().length);
	check("duplicate register throws", (() => {
		const r = new CommandRegistry();
		r.register({ type: "local", name: "x", description: "", async execute() { return { content: "" }; } });
		try {
			r.register({ type: "local", name: "x", description: "", async execute() { return { content: "" }; } });
			return false;
		} catch {
			return true;
		}
	})());

	// ── 3. dispatch + builtins ─────────────────────────────────────────────────
	console.error("[3] dispatch + builtins");
	const ctx = ctxWith("/tmp", reg);

	const help = await dispatchCommand(reg, "help", [], "/help", ctx);
	check("help → local, lists commands", help.kind === "local" && help.content.includes("/status"));
	check("help labels direct and picker commands", help.kind === "local" && help.content.includes("/status") && help.content.includes("direct") && help.content.includes("/theme") && help.content.includes("picker"));

	// /help <name>: the arg form describes one command (the no-arg form above only
	// lists). Assert structurally (no hardcoded description, so it survives copy
	// edits): "/<name>: <desc> [<type>]". Uses "cost" (not "status"), which is
	// neither a panel nor a picker command, so its "[local, direct]" ui tag stays
	// stable even as other commands move between ui classes. A leading slash on
	// the arg is stripped, so "/help /cost" matches "/help cost". An unknown name
	// is a clean isError, not a thrown exception (a bad /help arg must never crash
	// the dispatcher).
	const helpKnown = await dispatchCommand(reg, "help", ["cost"], "/help cost", ctx);
	check("help <name> → describes that command (name + [type/ui], not an error)", helpKnown.kind === "local" && helpKnown.isError !== true && helpKnown.content.startsWith("/cost: ") && helpKnown.content.includes("[local, direct]"));
	const helpSlash = await dispatchCommand(reg, "help", ["/cost"], "/help /cost", ctx);
	check("help </name> strips the leading slash (same as help <name>)", helpSlash.kind === "local" && helpKnown.kind === "local" && helpSlash.content === helpKnown.content);
	const helpUnknown = await dispatchCommand(reg, "help", ["zzz-nope"], "/help zzz-nope", ctx);
	check("help <unknown> → isError 'Unknown command', no throw", helpUnknown.kind === "local" && helpUnknown.isError === true && helpUnknown.content === "Unknown command: /zzz-nope");

	const status = await dispatchCommand(reg, "status", [], "/status", ctx);
	check("status → shows model", status.kind === "local" && status.content.includes("deepseek-v4-pro"));

	// /permissions reflects the THREADED effective config (CLI flags / env mode),
	// not just the settings file; falls back to settings when nothing is threaded.
	check("'/permissions' is registered", reg.has("permissions"));
	const permCtx: CommandContext = {
		...ctxWith("/tmp", reg),
		permissions: { mode: "plan", deny: ["Bash(rm:*)"], allow: ["Read"] },
	};
	const perm = await dispatchCommand(reg, "permissions", [], "/permissions", permCtx);
	check(
		"'/permissions' shows the effective mode + deny rule + always-permitted",
		perm.kind === "local" &&
			perm.content.includes("plan") &&
			perm.content.includes("Bash(rm:*)") &&
			perm.content.includes("always-permitted"),
	);
	const permFbCtx: CommandContext = {
		...ctxWith("/tmp", reg),
		settings: { permissions: { mode: "acceptEdits" } },
	};
	const permFb = await dispatchCommand(reg, "permissions", [], "/permissions", permFbCtx);
	check(
		"'/permissions' falls back to settings when no effective config is threaded",
		permFb.kind === "local" && permFb.content.includes("acceptEdits"),
	);

	// /bashes lists background processes (none running in this test process).
	check("'/bashes' is registered", reg.has("bashes"));
	const bashes = await dispatchCommand(reg, "bashes", [], "/bashes", ctx);
	check(
		"'/bashes' → local, reports no background processes",
		bashes.kind === "local" && bashes.content.includes("No background processes"),
	);

	// /hooks lists configured lifecycle hooks; empty by default, populated from settings.
	check("'/hooks' is registered", reg.has("hooks"));
	const hooksEmpty = await dispatchCommand(reg, "hooks", [], "/hooks", ctx);
	check(
		"'/hooks' → reports none when unconfigured",
		hooksEmpty.kind === "local" && hooksEmpty.content.includes("No hooks configured"),
	);
	const hooksCtx: CommandContext = {
		...ctxWith("/tmp", reg),
		settings: {
			hooks: {
				PreToolUse: [
					{ matcher: "Bash", hooks: [{ type: "command", command: "echo audit" }] },
				],
			},
		},
	};
	const hooksList = await dispatchCommand(reg, "hooks", [], "/hooks", hooksCtx);
	check(
		"'/hooks' lists a configured hook (event + matcher + command)",
		hooksList.kind === "local" &&
			hooksList.content.includes("PreToolUse") &&
			hooksList.content.includes("Bash") &&
			hooksList.content.includes("echo audit"),
	);

	// /context is a PromptCommand: it expands to a model prompt + session facts.
	check("'/context' is registered", reg.has("context"));
	const context = await dispatchCommand(reg, "context", [], "/context", ctx);
	check(
		"'/context' → prompt expansion with session facts",
		context.kind === "prompt" &&
			context.prompt.includes("Summarize the current working context") &&
			(context.additionalContext ?? "").includes("model=deepseek-v4-pro"),
	);

	// /design is a PromptCommand: it expands a site description into a full design
	// brief. Pure, no network. Assert every rule reaches the prompt and that the
	// untrusted description is fenced.
	check("'/design' is registered", reg.has("design"));
	const design = await dispatchCommand(
		reg,
		"design",
		["warm", "retro", "diner", "landing", "page"],
		'/design warm retro diner landing page',
		ctx,
	);
	const designOk =
		design.kind === "prompt" &&
		design.prompt.includes("<site_description>\nwarm retro diner landing page\n</site_description>") &&
		DESIGN_RULES.every((r) => design.prompt.includes(r)) &&
		BUILD_RULES.every((r) => design.prompt.includes(r));
	check("'/design <desc>' → fenced description + every design & build rule", designOk);
	const designEmpty = await dispatchCommand(reg, "design", [], "/design", ctx);
	check(
		"'/design' with no args → asks one question, scaffolds nothing",
		designEmpty.kind === "prompt" &&
			designEmpty.prompt.includes("Ask exactly ONE question") &&
			!designEmpty.prompt.includes("<site_description>"),
	);

	// /memory lists injected instruction files; create a temp AGENTS.md and assert it.
	check("'/memory' is registered", reg.has("memory"));
	{
		const memDir = mkdtempSync(join(tmpdir(), "svelka-mem-"));
		writeFileSync(join(memDir, "AGENTS.md"), "# test memory", "utf8");
		try {
			const mem = await dispatchCommand(reg, "memory", [], "/memory", ctxWith(memDir, reg));
			check(
				"'/memory' lists an AGENTS.md discovered in the working dir",
				mem.kind === "local" && mem.content.includes("AGENTS.md"),
			);
		} finally {
			rmSync(memDir, { recursive: true, force: true });
		}
	}

	// /export writes the session transcript to a Markdown file in cwd.
	check("'/export' is registered", reg.has("export"));
	{
		const expCwd = mkdtempSync(join(tmpdir(), "svelka-exp-"));
		const handle = createSession(expCwd);
		appendMessage(handle, { type: "user", content: "EXPORT_TEST_MARKER" });
		try {
			const expCtx: CommandContext = { ...ctxWith(expCwd, reg), sessionId: handle.id };
			const exp = await dispatchCommand(reg, "export", [], "/export", expCtx);
			const outPath = join(expCwd, `svelka-export-${handle.id}.md`);
			check(
				"'/export' writes a transcript file containing the messages",
				exp.kind === "local" &&
					!exp.isError &&
					existsSync(outPath) &&
					readFileSync(outPath, "utf8").includes("EXPORT_TEST_MARKER"),
			);
		} finally {
			rmSync(expCwd, { recursive: true, force: true });
			try {
				rmSync(handle.path, { force: true });
			} catch {
				/* best-effort session-file cleanup */
			}
		}
	}
	// Regression: a tool result containing ``` must not close the Markdown code fence
	// early, /export sizes each fence longer than any backtick run in the content
	// (mirrors the at-mention quoting fix). Otherwise the rest renders as raw markdown.
	{
		const expCwd = mkdtempSync(join(tmpdir(), "svelka-exp-"));
		const handle = createSession(expCwd);
		appendMessage(handle, { type: "user", content: "run it" });
		appendMessage(handle, {
			type: "tool_result",
			toolCallId: "t1",
			toolName: "Bash",
			content: "```\ninjected heading\n```",
			isError: false,
		});
		try {
			const expCtx: CommandContext = { ...ctxWith(expCwd, reg), sessionId: handle.id };
			await dispatchCommand(reg, "export", [], "/export", expCtx);
			const body = readFileSync(join(expCwd, `svelka-export-${handle.id}.md`), "utf8");
			check(
				"'/export' fences ```-containing content with a longer fence (no early close)",
				body.includes("````") && body.includes("injected heading"),
			);
		} finally {
			rmSync(expCwd, { recursive: true, force: true });
			try {
				rmSync(handle.path, { force: true });
			} catch {
				/* best-effort session-file cleanup */
			}
		}
	}

	const exit = await dispatchCommand(reg, "exit", [], "/exit", ctx);
	check("exit → isExit", exit.kind === "local" && exit.isExit === true);

	const model = await dispatchCommand(reg, "model", [], "/model", ctx);
	check("model (no args) → current model", model.kind === "local" && model.content.includes("deepseek-v4-pro"));

	const modelSet = await dispatchCommand(reg, "model", ["gpt-4o"], "/model gpt-4o", ctx);
	check("model (with arg) → honest about REPL-only", modelSet.kind === "local" && modelSet.content.includes("interactive REPL"));

	const clear = await dispatchCommand(reg, "clear", [], "/clear", ctx);
	check("clear → truthful headless no-op", clear.kind === "local" && clear.content.includes("no effect in headless"));

	const unknown = await dispatchCommand(reg, "doesnotexist", [], "/doesnotexist", ctx);
	check("unknown command → kind unknown", unknown.kind === "unknown");

	// dispatch's try/catch and jsx arm: every builtin above either succeeds or returns
	// its own isError, so the dispatcher-level catch (a command that THROWS) and the
	// jsx result branch had no builtin to exercise them. A buggy command must never
	// crash the REPL: a throw is caught and surfaced as a local isError, and a non-Error
	// throw is stringified (the err instanceof Error ? .message : String(err) else arm).
	const reg2 = new CommandRegistry();
	reg2.register({ type: "local", name: "boom", description: "", async execute() { throw new Error("kaboom"); } });
	reg2.register({ type: "local", name: "boomstr", description: "", async execute() { throw "raw-string-failure"; } });
	reg2.register({ type: "jsx", name: "panel", description: "", async execute() { return { content: "JSX-CONTENT" }; } });
	const boom = await dispatchCommand(reg2, "boom", [], "/boom", ctx);
	check("a command that throws an Error is caught as a local isError with its message", boom.kind === "local" && boom.isError === true && boom.content === "Command /boom failed: kaboom");
	const boomStr = await dispatchCommand(reg2, "boomstr", [], "/boomstr", ctx);
	check("a non-Error throw is stringified (String(err) else arm)", boomStr.kind === "local" && boomStr.isError === true && boomStr.content === "Command /boomstr failed: raw-string-failure");
	const panel = await dispatchCommand(reg2, "panel", [], "/panel", ctx);
	check("a jsx command dispatches to kind jsx with its content", panel.kind === "jsx" && panel.content === "JSX-CONTENT");

	// init writes a real file
	const initDir = "/tmp/svelka-cmd-init";
	try { rmSync(initDir, { recursive: true, force: true }); } catch {}
	const initCtx = ctxWith(initDir, reg);
	const init1 = await dispatchCommand(reg, "init", [], "/init", initCtx);
	check("init → creates settings.json", init1.kind === "local" && existsSync(`${initDir}/.nakata/settings.json`));
	const init2 = await dispatchCommand(reg, "init", [], "/init", initCtx);
	check("init (again) → already initialised", init2.kind === "local" && init2.content.includes("Already initialised"));
	try { rmSync(initDir, { recursive: true, force: true }); } catch {}

	// /loop: parseInterval unit cases + registry command (interactiveOnly, honest in headless).
	console.error("[4] /loop");
	check("'/loop' is registered", reg.has("loop"));
	check("parseInterval '30s' -> 30000ms", parseInterval("30s") === 30_000);
	check("parseInterval '5m' -> 300000ms", parseInterval("5m") === 300_000);
	check("parseInterval '2h' -> 7200000ms", parseInterval("2h") === 7_200_000);
	check("parseInterval '1d' -> 86400000ms", parseInterval("1d") === 86_400_000);
	check("parseInterval bare '15' -> minutes", parseInterval("15") === 900_000);
	check("parseInterval '0m' -> null (non-positive)", parseInterval("0m") === null);
	check("parseInterval 'run' -> null (not an interval)", parseInterval("run") === null);
	check("parseInterval '5x' -> null (bad unit)", parseInterval("5x") === null);
	const loop = await dispatchCommand(reg, "loop", ["5m", "run", "tests"], "/loop 5m run tests", ctx);
	check(
		"'/loop' -> local, honest that it's TUI-only in headless",
		loop.kind === "local" && loop.content.includes("no effect in headless"),
	);

	// /tree: user-facing turn numbers map to persisted message indexes. The
	// selected user message is the branch tip; later assistant output is excluded.
	console.error("[5] /tree");
	const priorRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	const treeHome = mkdtempSync(join(tmpdir(), "svelka-tree-command-"));
	const treeCwd = join(treeHome, "project");
	process.env.SVELKA_RUNTIME_HOME = treeHome;
	try {
		const source = createSession(treeCwd);
		appendMessage(source, { type: "user", content: "first question" });
		appendMessage(source, { type: "assistant", content: "first answer" });
		appendMessage(source, { type: "user", content: "second question" });
		appendMessage(source, { type: "assistant", content: "second answer" });
		const treeCtx = {
			...ctxWith(treeCwd, reg),
			sessionId: source.id,
			sessionPath: source.path,
		};
		const listed = await dispatchCommand(reg, "tree", [], "/tree", treeCtx);
		check(
			"'/tree' lists user turns without creating a branch",
			listed.kind === "local" &&
				listed.content.includes("first question") &&
				listed.content.includes("second question") &&
				listSessions(treeCwd).length === 1,
		);
		const created = await dispatchCommand(
			reg,
			"tree",
			["2"],
			"/tree 2",
			treeCtx,
		);
		const branchEntry = listSessions(treeCwd).find(
			(entry) => entry.id !== source.id,
		);
		const branchMessages = branchEntry
			? readSession(branchEntry.id, treeCwd)
			: [];
		check(
			"'/tree 2' branches through the second user turn",
			created.kind === "local" &&
				!created.isError &&
				branchMessages.length === 3 &&
				branchMessages[2]?.type === "user" &&
				branchMessages[2]?.content === "second question",
		);
	} finally {
		if (priorRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = priorRuntimeHome;
		rmSync(treeHome, { recursive: true, force: true });
	}

	console.error(`\n[smoke-commands] ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-commands] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
