// Svelka tool registry wiring, registers all built-in tools.
// Import this once; the returned registry is ready to pass to makeExecuteTool().
import { ToolRegistry } from "../tools/registry.ts";
import { readTool } from "../tools/read.ts";
import { writeTool } from "../tools/write.ts";
import { editTool } from "../tools/edit.ts";
import { multieditTool } from "../tools/multiedit.ts";
import { bashTool } from "../tools/bash.ts";
import { globTool } from "../tools/glob.ts";
import { grepTool } from "../tools/grep.ts";
import { lsTool } from "../tools/ls.ts";
import { webFetchTool } from "../tools/web-fetch.ts";
import { todoWriteTool } from "../tools/todo-write.ts";
import { notebookEditTool } from "../tools/notebook-edit.ts";
import { taskCreateTool } from "../tools/task-create.ts";
import { taskGetTool } from "../tools/task-get.ts";
import { taskListTool } from "../tools/task-list.ts";
import { taskUpdateTool } from "../tools/task-update.ts";
import { taskStopTool } from "../tools/task-stop.ts";
import { agentTool } from "../tools/agent.ts";
import { swarmStartTool } from "../tools/swarm.ts";
import { swarmStatusTool, swarmCancelTool, swarmResumeTool } from "../tools/swarm-control.ts";
import { sendMessageTool } from "../tools/send-message.ts";
import { structuredOutputTool } from "../tools/structured-output.ts";
import { memoryTool } from "../tools/memory.ts";
import { mnemonTool } from "../tools/mnemon.ts";
import { zeusTool } from "../tools/zeus.ts";
import { zeusStatusTool, zeusJoinTool, zeusCancelTool } from "../tools/zeus-session-tools.ts";
import { nestTool } from "../tools/nest.ts";
import { fleetTool } from "../tools/fleet.ts";
import { workflowTool } from "../tools/workflow.ts";
import { bashOutputTool } from "../tools/bash-output.ts";
import { killBashTool } from "../tools/kill-bash.ts";
import { webSearchTool } from "../tools/web-search.ts";
import { weatherTool } from "../tools/weather.ts";
import { enterPlanModeTool } from "../tools/enter-plan-mode.ts";
import { exitPlanModeTool } from "../tools/exit-plan-mode.ts";
import { setPermissionModeTool } from "../tools/set-permission-mode.ts";
import { enterWorktreeTool } from "../tools/enter-worktree.ts";
import { exitWorktreeTool } from "../tools/exit-worktree.ts";
import { askUserQuestionTool } from "../tools/ask-user-question.ts";
import { previewTool } from "../tools/preview.ts";
import { suggestionsTool } from "../tools/suggestions.ts";
import { slashCommandTool } from "../tools/slash-command.ts";
import { skillTool } from "../tools/skill.ts";
import { skillManageTool } from "../tools/skill-manage.ts";
import { listMcpResourcesTool } from "../tools/list-mcp-resources.ts";
import { readMcpResourceTool } from "../tools/read-mcp-resource.ts";
import { taskOutputTool } from "../tools/task-output.ts";
import { cronCreateTool } from "../tools/cron-create.ts";
import { cronListTool } from "../tools/cron-list.ts";
import { cronDeleteTool } from "../tools/cron-delete.ts";
import { scheduleWakeupTool } from "../tools/schedule-wakeup.ts";
import { scheduleTool } from "../tools/schedule.ts";
import { verifyPlanExecutionTool } from "../tools/verify-plan-execution.ts";
import { replTool } from "../tools/repl.ts";
import { pushNotificationTool } from "../tools/push-notification.ts";
import { monitorTool } from "../tools/monitor.ts";
import { toolSearchTool } from "../tools/tool-search.ts";
import { enableMcpTool } from "../tools/enable-mcp.ts";
import { lspTool } from "../tools/lsp.ts";
import { browserScreenshotTool } from "../tools/browser-screenshot.ts";
import { computerUseTool } from "../tools/computer-use.ts";
import {
  computerStatusTool,
  computerListAppsTool,
  computerListWindowsTool,
  computerListSurfacesTool,
  computerSnapshotTool,
  computerFindTool,
  computerGetTool,
  computerIsTool,
  computerWaitTool,
  computerLaunchAppTool,
  computerWindowTool,
  computerActTool,
  computerHoverTool,
  computerDragTool,
  computerPointerTool,
  computerScreenshotTool,
  computerCursorOverlayTool,
} from "../tools/agent-desktop-computer-use.ts";
import { createComputerExtendedTools } from "../tools/agent-desktop-extended.ts";
import { getProofReceiptTool } from "../tools/get-proof-receipt.ts";
import { recordRefusalTool } from "../tools/record-refusal.ts";
import { rememberPreferenceTool } from "../tools/remember-preference.ts";
import { scheduleTaskTool } from "../tools/schedule-task.ts";
import { updateWorkStateTool } from "../tools/update-workstate.ts";
import { shadowTool } from "../shadow/tool.ts";
import { wireSendTool } from "../tools/wire.ts";
import { botSendTool } from "../tools/bot-send.ts";
import { isEnvTruthy } from "../utils/env.ts";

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
  const registry = new ToolRegistry();
  registry.register(readTool);
  registry.register(writeTool);
  registry.register(editTool);
  registry.register(multieditTool);
  registry.register(bashTool);
  registry.register(globTool);
  registry.register(grepTool);
  registry.register(lsTool);
  registry.register(todoWriteTool);
  registry.register(webFetchTool);
  registry.register(webSearchTool);
  registry.register(weatherTool);
  registry.register(bashOutputTool);
  registry.register(killBashTool);
  registry.register(toolSearchTool);
  registry.register(scheduleTool);
  registry.register(scheduleTaskTool);
  registry.register(enableMcpTool);
  registry.register(skillTool);
  registry.register(skillManageTool);
  // ComputerUse is a core capability for headless development workers; keep
  // it visible in lean mode so the allowedTools gate can actually expose it.
  registry.register(computerUseTool);
  if (process.env.NAKATA_BOT_NAME) registry.register(botSendTool);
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
  const registry = new ToolRegistry();
  registry.register(readTool);
  registry.register(writeTool);
  registry.register(editTool);
  registry.register(multieditTool);
  registry.register(bashTool);
  registry.register(globTool);
  registry.register(grepTool);
  registry.register(lsTool);
  registry.register(webFetchTool);
  registry.register(todoWriteTool);
  registry.register(notebookEditTool);
  registry.register(taskCreateTool);
  registry.register(taskGetTool);
  registry.register(taskListTool);
  registry.register(taskUpdateTool);
  registry.register(taskStopTool);
  registry.register(taskOutputTool);
  registry.register(agentTool);
  registry.register(swarmStartTool);
  registry.register(swarmStatusTool);
  registry.register(swarmResumeTool);
  registry.register(swarmCancelTool);
  registry.register(sendMessageTool);
  registry.register(structuredOutputTool);
  registry.register(memoryTool);
  registry.register(mnemonTool);
  registry.register(zeusTool);
  registry.register(zeusStatusTool);
  registry.register(zeusJoinTool);
  registry.register(zeusCancelTool);
  registry.register(nestTool);
  registry.register(fleetTool);
  registry.register(workflowTool);
  registry.register(bashOutputTool);
  registry.register(killBashTool);
  registry.register(webSearchTool);
  registry.register(weatherTool);
  registry.register(enterPlanModeTool);
  registry.register(exitPlanModeTool);
  registry.register(setPermissionModeTool);
  registry.register(enterWorktreeTool);
  registry.register(exitWorktreeTool);
  registry.register(askUserQuestionTool);
  registry.register(previewTool);
  registry.register(suggestionsTool);
  registry.register(slashCommandTool);
  registry.register(skillTool);
  registry.register(skillManageTool);
  registry.register(listMcpResourcesTool);
  registry.register(readMcpResourceTool);
  registry.register(cronCreateTool);
  registry.register(cronListTool);
  registry.register(cronDeleteTool);
  registry.register(scheduleTool);
  registry.register(scheduleWakeupTool);
  registry.register(verifyPlanExecutionTool);
  registry.register(replTool);
  registry.register(pushNotificationTool);
  registry.register(monitorTool);
  registry.register(toolSearchTool);
  registry.register(scheduleTaskTool);
  registry.register(enableMcpTool);
  registry.register(lspTool);
  registry.register(browserScreenshotTool);
  registry.register(computerUseTool);
  registry.register(computerStatusTool);
  registry.register(computerListAppsTool);
  registry.register(computerListWindowsTool);
  registry.register(computerListSurfacesTool);
  registry.register(computerSnapshotTool);
  registry.register(computerFindTool);
  registry.register(computerGetTool);
  registry.register(computerIsTool);
  registry.register(computerWaitTool);
  registry.register(computerLaunchAppTool);
  registry.register(computerWindowTool);
  registry.register(computerActTool);
  registry.register(computerHoverTool);
  registry.register(computerDragTool);
  registry.register(computerPointerTool);
  registry.register(computerScreenshotTool);
  registry.register(computerCursorOverlayTool);
  for (const tool of createComputerExtendedTools()) registry.register(tool);
  registry.register(getProofReceiptTool);
  registry.register(recordRefusalTool);
  registry.register(rememberPreferenceTool);
  registry.register(updateWorkStateTool);
  // SetGoal is intentionally NOT registered: automatic goal-setting is disabled.
  // The persistent GOAL lifecycle used to auto-create a project-scoped goal that
  // activeGoal() then re-injected into EVERY session, so one unsatisfiable goal
  // (e.g. an external model download whose checks no act can auto-pass) locked
  // all sessions with "GOAL not yet satisfied". The lifecycle code stays in the
  // tree but is inert without a tool to create goals. Do not re-register this
  // without an explicit opt-in decision.
  registry.register(shadowTool);
  registry.register(wireSendTool);
  // Bot-to-bot hand-offs exist only inside a bot run (the sender is the bot).
  if (process.env.NAKATA_BOT_NAME) registry.register(botSendTool);
  return registry;
}
