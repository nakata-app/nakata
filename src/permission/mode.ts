// Svelka session-mode override, module singleton.
// The query loop consults getModeOverride() to override the configured
// PermissionMode at runtime (e.g. while the model is in plan mode).
// No runtime deps beyond the permission type definitions.

import type { ExecutionAuthority, UserTurnKind } from "../instruction-compiler/types.ts";
import type { PermissionMode } from "./types.ts";

let _modeOverride: PermissionMode | null = null;

// ── Turn-authority gate (defense-in-depth for the user-turn task boundary) ──
//
// Separate from _modeOverride on purpose: this is a per-TURN, USER-ORIGIN gate
// that reflects ProcessResult.authorizesWork and UserTurnKind. When the current
// user turn does not authorize work, the permission engine STRUCTURALLY blocks
// autonomous task execution, state-resumption, and mutation — while still
// letting factual QUESTION turns use read-only inspection. It is NEVER set on
// the peer/Wire execution path, so peer autonomy stays a separate authority
// domain.
let _turnAuthorityGate: ExecutionAuthority | null = null;
let _turnKindGate: UserTurnKind | null = null;

/** The execution authority of the in-flight user turn, or null when no
 *  user-origin turn is being gated (e.g. peer-origin work). */
export function getTurnAuthorityGate(): ExecutionAuthority | null {
	return _turnAuthorityGate;
}

/** The semantic kind of the in-flight user turn, or null when unset. */
export function getTurnKindGate(): UserTurnKind | null {
	return _turnKindGate;
}

/** Arm the gate for a user-origin turn. Call at turn start with the resolved
 *  ExecutionAuthority (and optional UserTurnKind); ALWAYS pair with
 *  clearTurnAuthorityGate() at turn end. */
export function setTurnAuthorityGate(authority: ExecutionAuthority, kind?: UserTurnKind): void {
	_turnAuthorityGate = authority;
	_turnKindGate = kind ?? null;
}

/** Disarm the gate. Must run at turn end (and before any peer-origin work) so
 *  a stale gate can never leak into a later authorized turn. */
export function clearTurnAuthorityGate(): void {
	_turnAuthorityGate = null;
	_turnKindGate = null;
}

/**
 * Turn-authority gate REMOVED: the harness must not derive per-turn tool
 * authority from the shape of the user's message. Classification survives in
 * the instruction compiler for task-state and stale-task semantics only; it
 * never feeds the permission engine again.
 */
export function isBlockedByTurnAuthority(
	_toolName: string,
	_toolIsReadOnly: boolean | undefined,
): boolean {
	return false;
}

// Listeners notified whenever the override changes, regardless of caller
// (Shift-Tab or a tool like EnterPlanMode/ExitPlanMode). The TUI subscribes
// so its header-badge state (permMode) stays in sync with tool-driven
// mode changes, not just keyboard-driven ones.
const _listeners = new Set<(m: PermissionMode | null) => void>();

/**
 * Returns the current session-mode override, or null if no override is active.
 * The query loop should prefer this over the settings-derived mode when non-null.
 */
export function getModeOverride(): PermissionMode | null {
	return _modeOverride;
}

/** Activate a session-mode override, replacing any previously set value. */
export function setModeOverride(m: PermissionMode): void {
	_modeOverride = m;
	for (const listener of _listeners) listener(m);
}

/** Remove the session-mode override, restoring settings-derived behaviour. */
export function clearModeOverride(): void {
	_modeOverride = null;
	for (const listener of _listeners) listener(null);
}

/**
 * Subscribe to mode-override changes. Returns an unsubscribe function.
 * Called with the new override value (or null when cleared).
 */
export function onModeOverrideChange(
	listener: (m: PermissionMode | null) => void,
): () => void {
	_listeners.add(listener);
	return () => _listeners.delete(listener);
}
