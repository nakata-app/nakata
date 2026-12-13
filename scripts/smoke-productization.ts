import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import type { CommandContext } from "../src/commands/types.ts";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		passed++;
		console.error(`  ok   ${name}`);
	} else {
		failed++;
		console.error(`  FAIL ${name}`);
	}
}

const root = mkdtempSync(join(tmpdir(), "svelka-product-"));
const registry = buildCommandRegistry();
const ctx: CommandContext = {
	cwd: root,
	sessionId: "product-smoke",
	sessionPath: join(root, "session.jsonl"),
	model: "deepseek-v4-pro",
	settings: {},
	toolNames: ["Read", "Write"],
	commands: registry.infos(),
};

try {
	const set = await dispatchCommand(
		registry,
		"config",
		["set", "tui.theme", "contrast"],
		"/config set tui.theme contrast",
		ctx,
	);
	const settingsPath = join(root, ".nakata", "settings.json");
	check(
		"config set writes the project layer",
		set.kind === "local" &&
			!set.isError &&
			existsSync(settingsPath) &&
			JSON.parse(readFileSync(settingsPath, "utf8")).tui.theme === "contrast",
	);

	const runtimeCtx = { ...ctx, settings: { tui: { theme: "contrast" } } };
	const get = await dispatchCommand(
		registry,
		"config",
		["get", "tui.theme"],
		"/config get tui.theme",
		runtimeCtx,
	);
	check(
		"config get reads a merged dot key",
		get.kind === "local" && get.content === '"contrast"',
	);

	const unset = await dispatchCommand(
		registry,
		"config",
		["unset", "tui.theme"],
		"/config unset tui.theme",
		ctx,
	);
	check(
		"config unset removes the project key",
		unset.kind === "local" &&
			!unset.isError &&
			JSON.parse(readFileSync(settingsPath, "utf8")).tui.theme === undefined,
	);

	const blocked = await dispatchCommand(
		registry,
		"config",
		["set", "__proto__.polluted", "true"],
		"/config set __proto__.polluted true",
		ctx,
	);
	check(
		"config set rejects prototype-pollution paths",
		blocked.kind === "local" && blocked.isError === true,
	);

	writeFileSync(settingsPath, "{broken", "utf8");
	const validate = await dispatchCommand(
		registry,
		"config",
		["validate"],
		"/config validate",
		ctx,
	);
	check(
		"config validate reports malformed layers",
		validate.kind === "local" && validate.isError === true,
	);
	writeFileSync(settingsPath, "{}\n", "utf8");

	const previousKey = process.env.DEEPSEEK_API_KEY;
	process.env.DEEPSEEK_API_KEY = "smoke-key";
	const doctor = await dispatchCommand(
		registry,
		"doctor",
		[],
		"/doctor",
		ctx,
	).finally(() => {
		if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
		else process.env.DEEPSEEK_API_KEY = previousKey;
	});
	check(
		"doctor performs offline filesystem/settings checks and advertises live mode",
		doctor.kind === "local" &&
			!doctor.isError &&
			doctor.content.includes("settings:      valid") &&
			doctor.content.includes("workspace:     readable + writable") &&
			doctor.content.includes("run /doctor --live"),
	);

	writeFileSync(
		join(root, ".mcp.json"),
		JSON.stringify({
			mcpServers: {
				broken: { command: "/definitely/missing/svelka-mcp" },
			},
		}),
	);
	const previousMcpHome = process.env.SVELKA_MCP_HOME;
	process.env.SVELKA_MCP_HOME = root;
	const mcp = await dispatchCommand(
		registry,
		"mcp",
		["test"],
		"/mcp test",
		ctx,
	).finally(() => {
		if (previousMcpHome === undefined) delete process.env.SVELKA_MCP_HOME;
		else process.env.SVELKA_MCP_HOME = previousMcpHome;
	});
	check(
		"mcp test reports failed server startup",
		mcp.kind === "local" &&
			mcp.isError === true &&
			mcp.content.includes("0/1 connected") &&
			mcp.content.includes("FAIL  broken"),
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.error(`\nsmoke-productization: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
