// Hermetic integration test for hook wiring in the REAL query loop (runQuery →
// buildGatedExecutor → HookManager → runner). No network: a fake provider emits
// a single tool_call on turn 1, then final text after seeing the tool result.
// Proves: PreToolUse block, PreToolUse "allow" bypasses ask, deny stays absolute
// (a hook cannot override it), PostToolUse additionalContext, and Stop firing.

import { existsSync, readFileSync, rmSync } from "node:fs";
import type { EngineEvent, ToolExecutor } from "../src/agent/engine.ts";
import { runQuery } from "../src/agent/query.ts";
import { makeSpawnAgent } from "../src/agent/subagent.ts";
import { HookManager } from "../src/hooks/manager.ts";
import type { HookSettings } from "../src/hooks/types.ts";
import type { PermissionConfig, PermissionContext } from "../src/permission/types.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { Tool, ToolContext } from "../src/tools/types.ts";
import type {
	CompletionEvent,
	CompletionRequest,
	ToolDefinition,
} from "../src/types/core.ts";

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

const ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };
const STOP_MARKER = "/tmp/svelka-hooks-stop.marker";

// Fake provider: turn 1 → one tool_call; turn 2 (after a tool_result lands in
// the history) → final text. Matches the real CompletionEvent contract.
function fakeProvider(toolName: string, toolInput: Record<string, unknown>): LLMProvider {
	return {
		type: "deepseek",
		model: "fake",
		async *complete(req: CompletionRequest): AsyncGenerator<CompletionEvent> {
			const hasToolResult = req.messages.some((m) => m.type === "tool_result");
			if (!hasToolResult) {
				yield { type: "tool_call", toolCall: { id: "call-1", name: toolName, input: toolInput } };
				yield { type: "done", stopReason: "tool_use" };
			} else {
				yield { type: "text", content: "FINAL-ANSWER" };
				yield { type: "done", stopReason: "end_turn" };
			}
		},
		async completeSync() { return "FINAL-ANSWER"; },
		async healthCheck() { return true; },
		async listModels() { return ["fake"]; },
	};
}

interface ScenarioResult {
	executed: boolean;
	toolResult?: { content: string; isError?: boolean };
	sawDone: boolean;
}

async function runScenario(opts: {
	toolName: string;
	toolInput?: Record<string, unknown>;
	hooks?: HookSettings;
	permission?: {
		config: PermissionConfig;
		ctx: PermissionContext;
		toolIsReadOnly?: (n: string) => boolean;
	};
}): Promise<ScenarioResult> {
	let executed = false;
	const executeTool: ToolExecutor = async () => {
		executed = true;
		return { content: "TOOL-RAN", isError: false };
	};

	const tools: ToolDefinition[] = [
		{ name: opts.toolName, description: "test tool", parametersJsonSchema: {} },
	];

	const hookMgr = opts.hooks
		? new HookManager({
				settings: opts.hooks,
				cwd: "/tmp",
				env: ENV,
				sessionId: "itest",
				transcriptPath: "/tmp/itest.jsonl",
				onMessage: () => {},
			})
		: undefined;

	const events = runQuery({
		provider: fakeProvider(opts.toolName, opts.toolInput ?? {}),
		model: "fake",
		systemPrompt: "",
		maxTokens: 100,
		tools,
		executeTool,
		messages: [{ type: "user", content: "go" }],
		permission: opts.permission,
		hooks: hookMgr,
		maxTurns: 4,
	});

	const res: ScenarioResult = { executed: false, sawDone: false };
	for await (const ev of events as AsyncGenerator<EngineEvent>) {
		if (ev.type === "tool_result" && ev.toolResult) {
			res.toolResult = { content: ev.toolResult.content, isError: ev.toolResult.isError };
		} else if (ev.type === "done") {
			res.sawDone = true;
		}
	}
	res.executed = executed;
	return res;
}

async function main(): Promise<void> {
	// ── 1. PreToolUse block (exit 2) ───────────────────────────────────────────
	console.error("[1] PreToolUse block stops the tool before it runs");
	const s1 = await runScenario({
		toolName: "Write",
		toolInput: { file_path: "/tmp/x" },
		hooks: {
			PreToolUse: [
				{ matcher: "Write", hooks: [{ type: "command", command: `echo "nope" 1>&2; exit 2` }] },
			],
		},
	});
	check("tool NOT executed", s1.executed === false);
	check("result is a hook block", (s1.toolResult?.content ?? "").includes("Blocked by a PreToolUse hook"));
	check("block reason surfaced", (s1.toolResult?.content ?? "").includes("nope"));
	check("result marked isError", s1.toolResult?.isError === true);
	check("run reached done", s1.sawDone === true);

	// ── 2. PreToolUse "allow" bypasses the ask prompt ──────────────────────────
	console.error("[2] PreToolUse allow bypasses a would-be 'ask' (headless deny)");
	const s2 = await runScenario({
		toolName: "Write",
		toolInput: { file_path: "/tmp/x" },
		permission: {
			config: { mode: "default" }, // Write in default mode → ask → headless DENY
			ctx: { cwd: "/tmp" },
			toolIsReadOnly: () => false,
		},
		hooks: {
			PreToolUse: [
				{
					hooks: [
						{
							type: "command",
							command: `printf '%s' '{"hookSpecificOutput":{"permissionDecision":"allow"}}'`,
						},
					],
				},
			],
		},
	});
	check("tool executed (ask bypassed)", s2.executed === true);
	check("result is the real tool output", (s2.toolResult?.content ?? "").includes("TOOL-RAN"));

	// Control: same permission, NO hook → headless ask must DENY (tool blocked).
	const s2b = await runScenario({
		toolName: "Write",
		toolInput: { file_path: "/tmp/x" },
		permission: { config: { mode: "default" }, ctx: { cwd: "/tmp" }, toolIsReadOnly: () => false },
	});
	check("control: without hook, ask → headless deny (not executed)", s2b.executed === false);

	// ── 3. deny rule is ABSOLUTE, a hook allow cannot override it ──────────────
	console.error("[3] deny rule cannot be overridden by a PreToolUse allow");
	const s3 = await runScenario({
		toolName: "Write",
		toolInput: { file_path: "/tmp/x" },
		permission: {
			config: { mode: "default", deny: ["Write"] },
			ctx: { cwd: "/tmp" },
			toolIsReadOnly: () => false,
		},
		hooks: {
			PreToolUse: [
				{
					hooks: [
						{
							type: "command",
							command: `printf '%s' '{"hookSpecificOutput":{"permissionDecision":"allow"}}'`,
						},
					],
				},
			],
		},
	});
	check("tool NOT executed (deny absolute)", s3.executed === false);
	check("result cites the deny rule", (s3.toolResult?.content ?? "").includes("Denied by rule"));

	// ── 4. PostToolUse additionalContext is appended to the result ─────────────
	console.error("[4] PostToolUse additionalContext appended");
	const s4 = await runScenario({
		toolName: "Write",
		toolInput: { file_path: "/tmp/x" },
		hooks: {
			PostToolUse: [
				{
					matcher: "Write",
					hooks: [
						{
							type: "command",
							command: `printf '%s' '{"hookSpecificOutput":{"additionalContext":"POST-CTX"}}'`,
						},
					],
				},
			],
		},
	});
	check("tool executed", s4.executed === true);
	check("result keeps tool output", (s4.toolResult?.content ?? "").includes("TOOL-RAN"));
	check("result has appended PostToolUse context", (s4.toolResult?.content ?? "").includes("POST-CTX"));

	const provenance = await runScenario({
		toolName: "Write",
		hooks: {
			PreToolUse: [{
				hooks: [{
					type: "command",
					command: `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:j.model==='fake'&&j.provider==='deepseek'?'allow':'deny'}}))})"`,
				}],
			}],
			PostToolUse: [{
				hooks: [{
					type: "command",
					command: `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);process.stdout.write(JSON.stringify({hookSpecificOutput:{additionalContext:[j.model,j.provider].join('|')}}))})"`,
				}],
			}],
		},
	});
	check(
		"tool hooks receive the exact query model and provider",
		provenance.executed &&
			(provenance.toolResult?.content ?? "").includes("fake|deepseek"),
	);

	// ── 5. Stop hook fires when the agent finishes ─────────────────────────────
	console.error("[5] Stop hook fires at end of run");
	try { rmSync(STOP_MARKER, { force: true }); } catch {}
	await runScenario({
		toolName: "Write",
		toolInput: { file_path: "/tmp/x" },
		hooks: {
			Stop: [{ hooks: [{ type: "command", command: `printf '%s' DONE > ${STOP_MARKER}` }] }],
		},
	});
	check("Stop marker written", existsSync(STOP_MARKER) && readFileSync(STOP_MARKER, "utf8").includes("DONE"));
	try { rmSync(STOP_MARKER, { force: true }); } catch {}

	// ── 6. SUB-AGENT runs under the same hook gate (security fix #1) ────────────
	// Before the fix, makeSpawnAgent ran the sub-agent's runQuery WITHOUT hooks,
	// so a PreToolUse block was bypassed by routing the call through Agent.
	console.error("[6] sub-agent inherits PreToolUse gating");
	let probed = false;
	const probeTool: Tool = {
		name: "Probe",
		description: "test probe tool",
		inputSchema: {},
		readOnly: false,
		async execute() {
			probed = true;
			return { content: "PROBED" };
		},
	};
	const baseRegistry = new ToolRegistry();
	baseRegistry.register(probeTool);
	const baseCtx: ToolContext = { cwd: "/tmp", env: ENV, readFileState: new Map() };
	const subHooks = new HookManager({
		settings: {
			PreToolUse: [
				{ matcher: "Probe", hooks: [{ type: "command", command: `echo "no probe" 1>&2; exit 2` }] },
			],
		},
		cwd: "/tmp",
		env: ENV,
		sessionId: "sub",
		transcriptPath: "/tmp/sub.jsonl",
		onMessage: () => {},
	});
	const spawn = makeSpawnAgent({
		provider: fakeProvider("Probe", {}),
		model: "fake",
		maxTokens: 100,
		buildSystemPrompt: async () => "",
		baseRegistry,
		baseCtx,
		hooks: subHooks,
	});
	const subRes = await spawn({ prompt: "use the Probe tool" });
	check("sub-agent: PreToolUse hook fired and BLOCKED the tool", probed === false);
	check("sub-agent: completed without crashing", typeof subRes.content === "string");

	console.error(`\n[smoke-hooks-integration] ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-hooks-integration] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
