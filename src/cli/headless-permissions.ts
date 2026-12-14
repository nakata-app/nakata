// Headless permission config: merge the settings cascade, SVELKA_PERMISSION_MODE
// and the CLI permission flags into the one PermissionConfig the engine reads.
// Split out of headless main(); precedence and warnings are unchanged.
import type { loadSettings } from "../config/settings.ts";
import { envRequestsAutoApproval, resolveAutoApproval } from "../permission/auto-approval.ts";
import { parseRuleString } from "../permission/engine.ts";
import { PERMISSION_MODES } from "../permission/types.ts";
import type { PermissionConfig, PermissionMode } from "../permission/types.ts";
import type { resolvePermissionFlags } from "./headless-options.ts";

export function resolveHeadlessPermissionConfig(
	settings: ReturnType<typeof loadSettings>["settings"],
	permFlags: ReturnType<typeof resolvePermissionFlags>,
): PermissionConfig {
	const permConfig = { ...((settings.permissions as PermissionConfig) ?? {}) };
	// Settings opt-in: permissions.skipDangerousModePermissionPrompt:true behaves as
	// bypassPermissions. Lowest precedence, the env var and CLI flags
	// below still override it; absolute deny rules always win regardless.
	if (
		(settings.permissions as { skipDangerousModePermissionPrompt?: unknown })
			?.skipDangerousModePermissionPrompt === true
	) {
		permConfig.mode = "bypassPermissions";
	}
	// Validate SVELKA_PERMISSION_MODE like the --permission-mode flag. An invalid /
	// misspelt value (e.g. "bypass" for "bypassPermissions") must NOT be applied: it
	// would silently fall through to ask→deny in headless, so an autonomous run the
	// operator believes is in bypass mode would instead deny everything. Warn loudly
	// and fall back to the settings/default mode rather than misconfigure silently.
	const rawMode = process.env.SVELKA_PERMISSION_MODE;
	const modeOverride =
		rawMode && (PERMISSION_MODES as readonly string[]).includes(rawMode)
			? (rawMode as PermissionMode)
			: undefined;
	if (rawMode && !modeOverride) {
		process.stderr.write(
			`[permission] ignoring invalid SVELKA_PERMISSION_MODE='${rawMode}' ` +
				`(expected one of: ${PERMISSION_MODES.join(", ")}); using the settings/default mode.\n`,
		);
	}
	if (modeOverride) permConfig.mode = modeOverride;
	// CLI flags (parity, parsed up top) take precedence over env/settings
	// for this run: --permission-mode overrides the mode; --allowedTools/
	// --disallowedTools are appended to the settings-loaded allow/deny rules.
	if (permFlags.mode) permConfig.mode = permFlags.mode;
	if (permFlags.allow.length > 0) {
		permConfig.allow = [...(permConfig.allow ?? []), ...permFlags.allow];
	}
	if (permFlags.onlyTools) permConfig.onlyTools = permFlags.onlyTools;
	if (permFlags.deny.length > 0) {
		permConfig.deny = [...(permConfig.deny ?? []), ...permFlags.deny];
	}
	// Auto mode (fail-safe allowlist): opt in via --auto/--auto-mode,
	// SVELKA_AUTO_MODE=1, or settings.permissions.mode === "autoMode". Every entry
	// point is normalized here into the ONE canonical field (permConfig.autoApprove)
	// so the engine reads a single source of truth (isAutoApprovalActive). When
	// active, the engine auto-approves ONLY classify-safe calls (in-cwd file edits,
	// filesystem/read-only bash, read-only web); everything else still asks and
	// deny rules stay absolute.
	if (
		resolveAutoApproval({
			cliAutoFlag:
				process.argv.includes("--auto") ||
				process.argv.includes("--auto-mode"),
			envAutoMode: envRequestsAutoApproval(),
			settingsAutoMode:
				(settings.permissions as { mode?: string } | undefined)?.mode ===
				"autoMode",
		})
	) {
		permConfig.autoApprove = { enabled: true };
	}
	return permConfig;
}

/**
 * Registered tools this run can never execute: whole-tool deny rules from
 * --disallowedTools and anything outside --only-tools. Content-scoped rules
 * ("Bash(git push:*)") leave the tool usable, so they never hide it.
 */
export function unusableToolNames(
	names: readonly string[],
	permFlags: ReturnType<typeof resolvePermissionFlags>,
): Set<string> {
	const denied = new Set(
		permFlags.deny
			.map(parseRuleString)
			.filter((rule) => rule.ruleContent === undefined)
			.map((rule) => rule.toolName),
	);
	return new Set(
		names.filter(
			(name) =>
				denied.has(name) ||
				(permFlags.onlyTools !== undefined && !permFlags.onlyTools.includes(name)),
		),
	);
}
