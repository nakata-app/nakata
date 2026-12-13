// auto-approval.ts — the ONE canonical source of truth for automatic permission
// approval ("auto mode" on the PERMISSION axis only).
//
// Before this module, "is automatic tool approval active?" was answered by an
// ad-hoc OR of two independent authorities scattered through the engine:
//     config.autoApprove?.enabled || mode === "autoMode"
// evaluated at multiple call sites (Agent -1 audit, finding P1a). That let the
// TUI (which sets mode) and headless (which sets autoApprove) drift, and forced
// every reader to remember both fields.
//
// The rule now: every entry point (TUI Shift+Tab mode, --auto/--auto-mode,
// SVELKA_AUTO_MODE, settings.permissions.mode) is NORMALIZED at its boundary
// into a single question answered here. Engine logic consumes ONLY
// isAutoApprovalActive(config); it never re-derives the truth from raw inputs.
//
// SCOPE: this is the permission/approval axis. Autonomous cross-turn
// continuation (the /goal + /loop + autonomous-loop machinery) is a SEPARATE
// concept and lives in src/continuation/*. A permission mode must not implicitly
// answer "should another autonomous turn run?" — see the continuation module.

import type { PermissionConfig, PermissionMode } from "./types.ts";

/**
 * The single predicate the permission engine consults: is automatic approval of
 * classify-safe tool calls active for this config?
 *
 * True when EITHER canonical input is set:
 *   - config.mode === "autoMode"        (TUI Shift+Tab, --permission-mode autoMode)
 *   - config.autoApprove?.enabled        (--auto / SVELKA_AUTO_MODE / settings)
 *
 * Both map to the same behavior; callers should prefer normalizeAutoApproval()
 * at the config boundary so downstream code only ever sees one field. This
 * function tolerates either so a config assembled by an older path still works.
 */
export function isAutoApprovalActive(
	config: Pick<PermissionConfig, "mode" | "autoApprove">,
): boolean {
	return config.autoApprove?.enabled === true || config.mode === "autoMode";
}

/**
 * The set of raw inputs that request automatic approval, from every supported
 * entry point. Any true value normalizes to autoApprove.enabled = true.
 */
export interface AutoApprovalInputs {
	/** --auto or --auto-mode present on argv. */
	cliAutoFlag?: boolean;
	/** SVELKA_AUTO_MODE=1|true. */
	envAutoMode?: boolean;
	/** settings.permissions.mode === "autoMode". */
	settingsAutoMode?: boolean;
	/** An explicit permission mode already chosen (e.g. TUI Shift+Tab). */
	explicitMode?: PermissionMode;
}

/** True iff SVELKA_AUTO_MODE is set to an enabling value. */
export function envRequestsAutoApproval(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.SVELKA_AUTO_MODE === "1" || env.SVELKA_AUTO_MODE === "true";
}

/**
 * Fold all supported entry-point inputs into the single canonical decision.
 * Use this at a configuration boundary (CLI/headless/TUI startup) so the engine
 * only ever sees the normalized result, never the raw inputs.
 */
export function resolveAutoApproval(inputs: AutoApprovalInputs): boolean {
	return (
		inputs.cliAutoFlag === true ||
		inputs.envAutoMode === true ||
		inputs.settingsAutoMode === true ||
		inputs.explicitMode === "autoMode"
	);
}

/**
 * Return a PermissionConfig with automatic approval normalized to the single
 * canonical field (autoApprove.enabled). The engine reads isAutoApprovalActive,
 * so this is belt-and-braces: it guarantees the two fields cannot disagree.
 *
 * We keep config.mode untouched (mode also carries acceptEdits/plan/etc.), but
 * whenever approval is active we set autoApprove.enabled = true so a single
 * boolean is authoritative regardless of which entry point set it.
 */
export function normalizeAutoApproval<T extends Pick<PermissionConfig, "mode" | "autoApprove">>(
	config: T,
): T {
	if (isAutoApprovalActive(config)) {
		return { ...config, autoApprove: { enabled: true } };
	}
	return config;
}
