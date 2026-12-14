// Smoke test for /output-style + the outputStyles module. No provider / network.
// Verifies: built-in styles, file persistence (via a TEMP home, so the real
// ~/.svelka is never touched), getOutputStyleConfig resolution, and command
// behaviour (list/set/invalid stay honest). The COMMAND persists to the real
// ~/.svelka/output-style, so that file is snapshotted and restored around the
// command tests, leaving no side effect on the user's machine.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchResult } from "../src/commands/dispatch.ts";
import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import { parseSlashCommand } from "../src/commands/parser.ts";
import type { CommandContext } from "../src/commands/types.ts";
import {
	getOutputStyleByName,
	getOutputStyleConfig,
	loadOutputStyleName,
	outputStyleNames,
	saveOutputStyleName,
} from "../src/constants/outputStyles.ts";
import type { McpManager } from "../src/mcp/manager.ts";
import { deferredMcpPromptSection } from "../src/mcp/wire.ts";
import { appendSharedPromptSections } from "../src/prompts/shared-sections.ts";
import { getSystemPrompt } from "../src/prompts/system.ts";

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
	// ── (i) pure functions with a TEMP home (real ~/.svelka untouched) ───────
	console.error("[i] outputStyles module (temp home)");
	const tmpHome = mkdtempSync(join(tmpdir(), "svelka-os-"));
	try {
		check(
			"built-ins are exactly default, Explanatory, Learning",
			JSON.stringify(outputStyleNames()) ===
				JSON.stringify(["default", "Explanatory", "Learning"]),
		);
		check("getOutputStyleByName(default) is null", getOutputStyleByName("default") === null);
		check(
			"Explanatory keeps coding instructions + has a prompt",
			getOutputStyleByName("Explanatory")?.keepCodingInstructions === true &&
				(getOutputStyleByName("Explanatory")?.prompt.length ?? 0) > 50,
		);
		check("Learning prompt mentions TODO(human)", getOutputStyleByName("Learning")?.prompt.includes("TODO(human)") === true);
		check("getOutputStyleByName(unknown) is null", getOutputStyleByName("nope") === null);
		check("loadOutputStyleName(temp, unset) = default", loadOutputStyleName(tmpHome) === "default");
		check("saveOutputStyleName(Learning, temp) ok", saveOutputStyleName("Learning", tmpHome) === true);
		check("loadOutputStyleName(temp) = Learning after save", loadOutputStyleName(tmpHome) === "Learning");
		check("saveOutputStyleName(invalid, temp) = false", saveOutputStyleName("Bogus", tmpHome) === false);
		check("invalid save did not overwrite the temp value", loadOutputStyleName(tmpHome) === "Learning");
	} finally {
		rmSync(tmpHome, { recursive: true, force: true });
	}

	// ── (a-e) command, real home snapshotted + restored ──────────────────────
	console.error("[a-e] /output-style command (real home snapshot/restore)");
	const realPath = join(homedir(), ".svelka", "output-style");
	const orig = existsSync(realPath) ? readFileSync(realPath, "utf8") : null;
	try {
		const reg = buildCommandRegistry();
		check("a: /output-style registered", reg.has("output-style"));

		const listR = await disp(reg, "/output-style");
		check(
			"b: list shows all three styles",
			listR.kind === "local" &&
				["default", "Explanatory", "Learning"].every((n) => listR.content.includes(n)),
		);

		const setR = await disp(reg, "/output-style Explanatory");
		check("c: set Explanatory is not an error", setR.kind === "local" && setR.isError !== true);
		check("c: Explanatory persisted", loadOutputStyleName() === "Explanatory");
		check("c: getOutputStyleConfig resolves to Explanatory", (await getOutputStyleConfig())?.name === "Explanatory");

		const defR = await disp(reg, "/output-style default");
		check("d: reset to default is not an error", defR.kind === "local" && defR.isError !== true);
		check("d: getOutputStyleConfig is null at default", (await getOutputStyleConfig()) === null);

		const badR = await disp(reg, "/output-style Bogus");
		check("e: unknown style is an error", badR.kind === "local" && badR.isError === true);
	} finally {
		if (orig !== null) writeFileSync(realPath, orig);
		else if (existsSync(realPath)) rmSync(realPath, { force: true });
	}

	// ── (f) style has ONE owner; shared tail cannot duplicate it ───────────────
	console.error("[f] output-style ownership + entrypoint shared-tail wiring");
	{
		const root = join(import.meta.dir, "..");
		const helper = readFileSync(
			join(root, "src/prompts/shared-sections.ts"),
			"utf8",
		);
		const system = readFileSync(join(root, "src/prompts/system.ts"), "utf8");
		check(
			"f: system prompt builder owns output-style resolution",
			system.includes("getOutputStyleConfig(workingDirectory)"),
		);
		check(
			"f: shared tail does not resolve output style again",
			!helper.includes("getOutputStyleConfig") && !helper.includes("# Output Style:"),
		);
		for (const section of ["# Available Skills", "# MCP Server Instructions"]) {
			check(`f: helper appends "${section}"`, helper.includes(section));
		}
		for (const [label, file] of [
			["TUI", "src/tui2/shared/index.tsx"],
			["CLI", "src/cli/headless.ts"],
		] as const) {
			const src = readFileSync(join(root, file), "utf8");
			check(
				`f: ${label} calls appendSharedPromptSections`,
				src.includes("appendSharedPromptSections("),
			);
		}

		const cwd = mkdtempSync(join(tmpdir(), "svelka-style-once-"));
		mkdirSync(join(cwd, ".svelka"), { recursive: true });
		writeFileSync(
			join(cwd, ".svelka", "settings.json"),
			JSON.stringify({
				outputStyle: {
					name: "OnceStyle",
					prompt: "STYLE_ONCE_MARKER",
					keepCodingInstructions: true,
				},
			}),
		);
		try {
			const base = (
				await getSystemPrompt([], "deepseek-v4-pro", undefined, undefined, cwd)
			).join("\n\n");
			const assembled = await appendSharedPromptSections(base, [], [], cwd);
			check(
				"f: non-default output style is injected exactly once",
				(assembled.match(/STYLE_ONCE_MARKER/g) ?? []).length === 1,
			);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}

	// ── (g) capability use is autonomous, not delegated to the user ─────────
	console.error("[g] autonomous capability selection");
	{
		const prompt = await appendSharedPromptSections(
			"base",
			[{ name: "computer-use", description: "Control the desktop." }],
			[],
		);
		check(
			"g: model invokes matching skills itself",
			prompt.includes("invoke the Skill tool yourself"),
		);
		check(
			"g: model does not ask the user to invoke skills",
			prompt.includes("Do not ask the user to invoke a skill or type a slash command"),
		);
		const compactCatalog = await appendSharedPromptSections(
			"base",
			[
				{
					name: "alpha-skill",
					description: `DESCRIPTION_SENTINEL_${"x".repeat(1_000)}`,
				},
				{
					name: "beta-skill",
					description: `SECOND_SENTINEL_${"y".repeat(1_000)}`,
				},
				{
					name: "builtin-critical",
					description: "BUILTIN_DESCRIPTION_SENTINEL",
					source: "builtin",
				},
			],
			[],
		);
		check(
			"g: compact skill catalog keeps every semantic skill name",
			compactCatalog.includes("alpha-skill") &&
				compactCatalog.includes("beta-skill"),
		);
		check(
			"g: compact user-skill catalog omits verbose descriptions",
			!compactCatalog.includes("DESCRIPTION_SENTINEL_") &&
				!compactCatalog.includes("SECOND_SENTINEL_"),
		);
		check(
			"g: builtin skill descriptions remain advertised",
			compactCatalog.includes("- builtin-critical:"),
		);
		const deferredPrompt = deferredMcpPromptSection({
			deferredServerNames: () => ["spotify"],
		} as McpManager);
		check(
			"g: model enables matching lazy MCP itself",
			deferredPrompt.includes("call EnableMcp yourself"),
		);
		check(
			"g: model does not ask the user to enable MCP",
			deferredPrompt.includes("Do not ask the user to enable it"),
		);
	}

	console.error(`\n[output-style] ${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
