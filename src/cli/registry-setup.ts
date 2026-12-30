// Svelka tool registry wiring, registers all built-in tools.
// Import this once; the returned registry is ready to pass to makeExecuteTool().
//
// Tool modules are loaded on demand via static string-literal require() so:
//   1. Importing this module for helpers/notices/profile parsing pays ~0ms.
//   2. `--lean` / `buildCoreRegistry()` loads ONLY the 21 core tools and skips
//      parsing/evaluating all 50+ extended tool modules (directors, MCP, desktop
//      automation, shadow, browser, LSP, etc.).
//   3. `buildRegistry()` / `buildLazyFullRegistry()` preserve exact synchronous
//      signatures and exact registration order, and static string literals stay
//      100% bundleable by `bun build --compile`.
import type { ToolRegistry } from "../tools/registry.ts";
import { isEnvTruthy } from "../utils/env.ts";

declare const require: (id: string) => unknown;

function newToolRegistry(): ToolRegistry {
	const { ToolRegistry: ToolRegistryCtor } =
		require("../tools/registry.ts") as typeof import("../tools/registry.ts");
	return new ToolRegistryCtor();
}

/** One source of truth for CLI/TUI lean-mode selection. */
export function isLeanRequested(
	args: string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return args.includes("--lean") || isEnvTruthy(env.SVELKA_LEAN);
}

/**
 * Tiered tool loading: the model starts with the core surface and discovers
 * the rest via ToolSearch (auto-attached for the next turn). Execution,
 * permissions, deny rules, and audit always see the FULL registry, so tiering
 * only shrinks the per-turn schema prefix, never capability.
 * Default ON (measured 42-67% input-token cut, quality parity in gates +
 * dogfood). Opt out per-process with SVELKA_TIERED_TOOLS=0|false|no|off.
 */
export function isTieredToolsRequested(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const raw = env.SVELKA_TIERED_TOOLS;
	if (raw === undefined) return true;
	const v = raw.trim().toLowerCase();
	return !(v === "0" || v === "false" || v === "no" || v === "off");
}

/** Names of the core surface: the eager set when tiering is on in --lean mode. */
export function coreToolNames(): string[] {
	return buildCoreRegistry()
		.all()
		.map((t) => t.name);
}

/**
 * Interactive core surface: exposes all coding, agent, swarm, wire, plan,
 * worktree, task, LSP, and memory tools from turn 1 while keeping bulky
 * Computer* GUI sub-tools deferred behind ComputerUse / ToolSearch. This avoids
 * mid-session tools[] mutations (which wipe 200K+ prompt caches on OpenRouter).
 */
export function interactiveCoreToolNames(): string[] {
	return buildRegistry()
		.all()
		.filter((t) => t.name === "ComputerUse" || !t.name.startsWith("Computer"))
		.map((t) => t.name);
}

/** Short prompt contract for tiered mode: how to reach non-eager tools. */
export function tieredToolsNotice(eagerCount: number, totalCount: number): string {
	return (
		`Tool surface is tiered: ${eagerCount} of ${totalCount} tools are active ` +
		`this turn. Any other tool remains fully available: call ToolSearch with ` +
		`a keyword (e.g. "cron", "image", "worktree") and it is attached for ` +
		`your next turn, then call it by name. Nothing is disabled; discovery ` +
		`costs one search on first use per session.`
	);
}

/** Short, visible startup notice for the interactive transcript. */
export function leanStartupNotice(toolCount: number): string {
	return `lean mode · ${toolCount} core tools · MCP servers load on demand · restart without --lean for the full surface`;
}

/**
 * Lean coding surface. For SVELKA_LEAN / headless micro-tasks: enough
 * to read, edit, search, and shell, without directors / MCP / vision schema bloat.
 * EnableMcp + ToolSearch stay so the model can opt into heavier surfaces.
 */
export function buildCoreRegistry(): ToolRegistry {
  const registry = newToolRegistry();
  registry.register((require("../tools/read.ts") as typeof import("../tools/read.ts")).readTool);
  registry.register((require("../tools/write.ts") as typeof import("../tools/write.ts")).writeTool);
  registry.register((require("../tools/edit.ts") as typeof import("../tools/edit.ts")).editTool);
  registry.register((require("../tools/multiedit.ts") as typeof import("../tools/multiedit.ts")).multieditTool);
  registry.register((require("../tools/bash.ts") as typeof import("../tools/bash.ts")).bashTool);
  registry.register((require("../tools/glob.ts") as typeof import("../tools/glob.ts")).globTool);
  registry.register((require("../tools/grep.ts") as typeof import("../tools/grep.ts")).grepTool);
  registry.register((require("../tools/ls.ts") as typeof import("../tools/ls.ts")).lsTool);
  registry.register((require("../tools/todo-write.ts") as typeof import("../tools/todo-write.ts")).todoWriteTool);
  registry.register((require("../tools/web-fetch.ts") as typeof import("../tools/web-fetch.ts")).webFetchTool);
  registry.register((require("../tools/web-search.ts") as typeof import("../tools/web-search.ts")).webSearchTool);
  registry.register((require("../tools/weather.ts") as typeof import("../tools/weather.ts")).weatherTool);
  registry.register((require("../tools/bash-output.ts") as typeof import("../tools/bash-output.ts")).bashOutputTool);
  registry.register((require("../tools/kill-bash.ts") as typeof import("../tools/kill-bash.ts")).killBashTool);
  registry.register((require("../tools/tool-search.ts") as typeof import("../tools/tool-search.ts")).toolSearchTool);
  registry.register((require("../tools/schedule.ts") as typeof import("../tools/schedule.ts")).scheduleTool);
  registry.register((require("../tools/schedule-task.ts") as typeof import("../tools/schedule-task.ts")).scheduleTaskTool);
  registry.register((require("../tools/enable-mcp.ts") as typeof import("../tools/enable-mcp.ts")).enableMcpTool);
  registry.register((require("../tools/skill.ts") as typeof import("../tools/skill.ts")).skillTool);
  registry.register((require("../tools/skill-manage.ts") as typeof import("../tools/skill-manage.ts")).skillManageTool);
  // ComputerUse is a core capability for headless development workers; keep
  // it visible in lean mode so the allowedTools gate can actually expose it.
  registry.register((require("../tools/computer-use.ts") as typeof import("../tools/computer-use.ts")).computerUseTool);
  if (process.env.NAKATA_BOT_NAME) {
    registry.register((require("../tools/bot-send.ts") as typeof import("../tools/bot-send.ts")).botSendTool);
  }
  return registry;
}

/**
 * Ultra-lean read-only exploration profile (5 tools) for scout/research runs.
 * Keeps initial wire tool-schema payload minimal while ToolSearch allows
 * on-demand expansion if needed.
 */
export function scoutToolNames(): string[] {
  return ["Read", "Glob", "Grep", "LS", "ToolSearch"];
}

export const TOOL_PROFILE_NAMES = ["scout", "minimal", "lean", "interactive", "full"] as const;
export type ToolProfileName = (typeof TOOL_PROFILE_NAMES)[number];

export function parseToolProfile(raw: string | undefined): ToolProfileName | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  return (TOOL_PROFILE_NAMES as readonly string[]).includes(v)
    ? (v as ToolProfileName)
    : undefined;
}

/**
 * Resolve a named tool-visibility profile into its initial visible tool names,
 * or `null` for `"full"` (unrestricted surface).
 */
export function resolveToolProfileNames(profile: ToolProfileName): string[] | null {
  switch (profile) {
    case "scout":
      return scoutToolNames();
    case "minimal":
      return minimalEagerToolNames();
    case "lean":
      return coreToolNames();
    case "interactive":
      return interactiveCoreToolNames();
    case "full":
      return null;
  }
}

/**
 * Minimal coding core kept visible on turn 1 in lazy-full mode.
 * All other tools (105+) stay registered and reachable via ToolSearch / EnableMcp.
 */
export function minimalEagerToolNames(): string[] {
  return [
    "Read",
    "Write",
    "Edit",
    "MultiEdit",
    "Bash",
    "Glob",
    "Grep",
    "LS",
    "ToolSearch",
    "EnableMcp",
  ];
}

/** Names of tools that are cheap to register eagerly and remain visible at startup. */
function eagerToolNames(): string[] {
  return minimalEagerToolNames();
}

/**
 * Full tool surface with deferred schema loading. The full registry is built
 * immediately so get()/all()/toDefinitions() are complete, but only the
 * cheap core tools are visible to the model at startup. The remaining tools are
 * attached lazily via ToolSearch or by calling EnableMcp, exactly like tiered
 * mode, so the first-turn schema matches lean mode without losing any capability.
 *
 * This shaves ~112k schema characters from the initial provider request while
 * keeping the entire built-in surface available on demand.
 */
export function buildLazyFullRegistry(): ToolRegistry {
  const registry = buildRegistry();
  registry.setVisible(eagerToolNames());
  return registry;
}

export function buildRegistry(): ToolRegistry {
  const registry = newToolRegistry();
  const swarmControl = require("../tools/swarm-control.ts") as typeof import("../tools/swarm-control.ts");
  const zeusSessionTools = require("../tools/zeus-session-tools.ts") as typeof import("../tools/zeus-session-tools.ts");
  const desktopComputerUse = require("../tools/agent-desktop-computer-use.ts") as typeof import("../tools/agent-desktop-computer-use.ts");
  const desktopExtended = require("../tools/agent-desktop-extended.ts") as typeof import("../tools/agent-desktop-extended.ts");

  registry.register((require("../tools/read.ts") as typeof import("../tools/read.ts")).readTool);
  registry.register((require("../tools/write.ts") as typeof import("../tools/write.ts")).writeTool);
  registry.register((require("../tools/edit.ts") as typeof import("../tools/edit.ts")).editTool);
  registry.register((require("../tools/multiedit.ts") as typeof import("../tools/multiedit.ts")).multieditTool);
  registry.register((require("../tools/bash.ts") as typeof import("../tools/bash.ts")).bashTool);
  registry.register((require("../tools/glob.ts") as typeof import("../tools/glob.ts")).globTool);
  registry.register((require("../tools/grep.ts") as typeof import("../tools/grep.ts")).grepTool);
  registry.register((require("../tools/ls.ts") as typeof import("../tools/ls.ts")).lsTool);
  registry.register((require("../tools/web-fetch.ts") as typeof import("../tools/web-fetch.ts")).webFetchTool);
  registry.register((require("../tools/todo-write.ts") as typeof import("../tools/todo-write.ts")).todoWriteTool);
  registry.register((require("../tools/notebook-edit.ts") as typeof import("../tools/notebook-edit.ts")).notebookEditTool);
  registry.register((require("../tools/task-create.ts") as typeof import("../tools/task-create.ts")).taskCreateTool);
  registry.register((require("../tools/task-get.ts") as typeof import("../tools/task-get.ts")).taskGetTool);
  registry.register((require("../tools/task-list.ts") as typeof import("../tools/task-list.ts")).taskListTool);
  registry.register((require("../tools/task-update.ts") as typeof import("../tools/task-update.ts")).taskUpdateTool);
  registry.register((require("../tools/task-stop.ts") as typeof import("../tools/task-stop.ts")).taskStopTool);
  registry.register((require("../tools/task-output.ts") as typeof import("../tools/task-output.ts")).taskOutputTool);
  registry.register((require("../tools/agent.ts") as typeof import("../tools/agent.ts")).agentTool);
  registry.register((require("../tools/swarm.ts") as typeof import("../tools/swarm.ts")).swarmStartTool);
  registry.register(swarmControl.swarmStatusTool);
  registry.register(swarmControl.swarmResumeTool);
  registry.register(swarmControl.swarmCancelTool);
  registry.register((require("../tools/send-message.ts") as typeof import("../tools/send-message.ts")).sendMessageTool);
  registry.register((require("../tools/structured-output.ts") as typeof import("../tools/structured-output.ts")).structuredOutputTool);
  registry.register((require("../tools/memory.ts") as typeof import("../tools/memory.ts")).memoryTool);
  registry.register((require("../tools/mnemon.ts") as typeof import("../tools/mnemon.ts")).mnemonTool);
  registry.register((require("../tools/zeus.ts") as typeof import("../tools/zeus.ts")).zeusTool);
  registry.register(zeusSessionTools.zeusStatusTool);
  registry.register(zeusSessionTools.zeusJoinTool);
  registry.register(zeusSessionTools.zeusCancelTool);
  registry.register((require("../tools/nest.ts") as typeof import("../tools/nest.ts")).nestTool);
  registry.register((require("../tools/fleet.ts") as typeof import("../tools/fleet.ts")).fleetTool);
  registry.register((require("../tools/workflow.ts") as typeof import("../tools/workflow.ts")).workflowTool);
  registry.register((require("../tools/bash-output.ts") as typeof import("../tools/bash-output.ts")).bashOutputTool);
  registry.register((require("../tools/kill-bash.ts") as typeof import("../tools/kill-bash.ts")).killBashTool);
  registry.register((require("../tools/web-search.ts") as typeof import("../tools/web-search.ts")).webSearchTool);
  registry.register((require("../tools/weather.ts") as typeof import("../tools/weather.ts")).weatherTool);
  registry.register((require("../tools/enter-plan-mode.ts") as typeof import("../tools/enter-plan-mode.ts")).enterPlanModeTool);
  registry.register((require("../tools/exit-plan-mode.ts") as typeof import("../tools/exit-plan-mode.ts")).exitPlanModeTool);
  registry.register((require("../tools/set-permission-mode.ts") as typeof import("../tools/set-permission-mode.ts")).setPermissionModeTool);
  registry.register((require("../tools/enter-worktree.ts") as typeof import("../tools/enter-worktree.ts")).enterWorktreeTool);
  registry.register((require("../tools/exit-worktree.ts") as typeof import("../tools/exit-worktree.ts")).exitWorktreeTool);
  registry.register((require("../tools/ask-user-question.ts") as typeof import("../tools/ask-user-question.ts")).askUserQuestionTool);
  registry.register((require("../tools/preview.ts") as typeof import("../tools/preview.ts")).previewTool);
  registry.register((require("../tools/suggestions.ts") as typeof import("../tools/suggestions.ts")).suggestionsTool);
  registry.register((require("../tools/slash-command.ts") as typeof import("../tools/slash-command.ts")).slashCommandTool);
  registry.register((require("../tools/skill.ts") as typeof import("../tools/skill.ts")).skillTool);
  registry.register((require("../tools/skill-manage.ts") as typeof import("../tools/skill-manage.ts")).skillManageTool);
  registry.register((require("../tools/list-mcp-resources.ts") as typeof import("../tools/list-mcp-resources.ts")).listMcpResourcesTool);
  registry.register((require("../tools/read-mcp-resource.ts") as typeof import("../tools/read-mcp-resource.ts")).readMcpResourceTool);
  registry.register((require("../tools/cron-create.ts") as typeof import("../tools/cron-create.ts")).cronCreateTool);
  registry.register((require("../tools/cron-list.ts") as typeof import("../tools/cron-list.ts")).cronListTool);
  registry.register((require("../tools/cron-delete.ts") as typeof import("../tools/cron-delete.ts")).cronDeleteTool);
  registry.register((require("../tools/schedule.ts") as typeof import("../tools/schedule.ts")).scheduleTool);
  registry.register((require("../tools/schedule-wakeup.ts") as typeof import("../tools/schedule-wakeup.ts")).scheduleWakeupTool);
  registry.register((require("../tools/verify-plan-execution.ts") as typeof import("../tools/verify-plan-execution.ts")).verifyPlanExecutionTool);
  registry.register((require("../tools/repl.ts") as typeof import("../tools/repl.ts")).replTool);
  registry.register((require("../tools/push-notification.ts") as typeof import("../tools/push-notification.ts")).pushNotificationTool);
  registry.register((require("../tools/monitor.ts") as typeof import("../tools/monitor.ts")).monitorTool);
  registry.register((require("../tools/tool-search.ts") as typeof import("../tools/tool-search.ts")).toolSearchTool);
  registry.register((require("../tools/schedule-task.ts") as typeof import("../tools/schedule-task.ts")).scheduleTaskTool);
  registry.register((require("../tools/enable-mcp.ts") as typeof import("../tools/enable-mcp.ts")).enableMcpTool);
  registry.register((require("../tools/lsp.ts") as typeof import("../tools/lsp.ts")).lspTool);
  registry.register((require("../tools/browser-screenshot.ts") as typeof import("../tools/browser-screenshot.ts")).browserScreenshotTool);
  registry.register((require("../tools/computer-use.ts") as typeof import("../tools/computer-use.ts")).computerUseTool);
  registry.register(desktopComputerUse.computerStatusTool);
  registry.register(desktopComputerUse.computerListAppsTool);
  registry.register(desktopComputerUse.computerListWindowsTool);
  registry.register(desktopComputerUse.computerListSurfacesTool);
  registry.register(desktopComputerUse.computerSnapshotTool);
  registry.register(desktopComputerUse.computerFindTool);
  registry.register(desktopComputerUse.computerGetTool);
  registry.register(desktopComputerUse.computerIsTool);
  registry.register(desktopComputerUse.computerWaitTool);
  registry.register(desktopComputerUse.computerLaunchAppTool);
  registry.register(desktopComputerUse.computerWindowTool);
  registry.register(desktopComputerUse.computerActTool);
  registry.register(desktopComputerUse.computerHoverTool);
  registry.register(desktopComputerUse.computerDragTool);
  registry.register(desktopComputerUse.computerPointerTool);
  registry.register(desktopComputerUse.computerScreenshotTool);
  registry.register(desktopComputerUse.computerCursorOverlayTool);
  for (const tool of desktopExtended.createComputerExtendedTools()) registry.register(tool);
  registry.register((require("../tools/get-proof-receipt.ts") as typeof import("../tools/get-proof-receipt.ts")).getProofReceiptTool);
  registry.register((require("../tools/record-refusal.ts") as typeof import("../tools/record-refusal.ts")).recordRefusalTool);
  registry.register((require("../tools/remember-preference.ts") as typeof import("../tools/remember-preference.ts")).rememberPreferenceTool);
  registry.register((require("../tools/update-workstate.ts") as typeof import("../tools/update-workstate.ts")).updateWorkStateTool);
  // SetGoal is intentionally NOT registered: automatic goal-setting is disabled.
  // The persistent GOAL lifecycle used to auto-create a project-scoped goal that
  // activeGoal() then re-injected into EVERY session, so one unsatisfiable goal
  // (e.g. an external model download whose checks no act can auto-pass) locked
  // all sessions with "GOAL not yet satisfied". The lifecycle code stays in the
  // tree but is inert without a tool to create goals. Do not re-register this
  // without an explicit opt-in decision.
  registry.register((require("../shadow/tool.ts") as typeof import("../shadow/tool.ts")).shadowTool);
  registry.register((require("../tools/wire.ts") as typeof import("../tools/wire.ts")).wireSendTool);
  // Bot-to-bot hand-offs exist only inside a bot run (the sender is the bot).
  if (process.env.NAKATA_BOT_NAME) {
    registry.register((require("../tools/bot-send.ts") as typeof import("../tools/bot-send.ts")).botSendTool);
  }
  return registry;
}
