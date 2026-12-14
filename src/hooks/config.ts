// Normalize the raw `hooks` block from the settings cascade into a validated
// HookSettings. Settings are USER-SUPPLIED JSON (a system boundary), so this
// validates defensively and drops malformed entries with a one-line warning
// rather than throwing.
//
// Accepted shapes per event:
//   1. Canonical:   "PreToolUse": [ { "matcher": "Bash", "hooks": [ {type,command} ] } ]
//   2. Shorthand:   "Stop": [ { "type": "command", "command": "..." } ]
//      (a bare list of hook commands → wrapped in one matcher-less group)

import {
	HOOK_EVENTS,
	type HookCommand,
	type HookEvent,
	type HookMatcherGroup,
	type HookSettings,
} from "./types.ts";

const MAX_HOOK_TIMEOUT_MS = 600_000;

/** A timeout accepted by the timer, or undefined for the default. */
export function boundedHookTimeout(timeout: unknown): number | undefined {
	if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
		return undefined;
	}
	return Math.min(timeout, MAX_HOOK_TIMEOUT_MS);
}

function isObj(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Coerce one entry into a HookCommand, or null if invalid. */
function toCommand(raw: unknown, warn: (m: string) => void): HookCommand | null {
	if (!isObj(raw)) return null;
	const type = raw["type"];
	if (type !== "command") {
		if (type !== undefined) {
			warn(`unsupported hook type '${String(type)}' (only "command"), skipped`);
		}
		return null;
	}
	const command = raw["command"];
	if (typeof command !== "string" || command.trim() === "") {
		warn(`hook of type "command" missing a non-empty command, skipped`);
		return null;
	}
	if (command.includes("\0")) {
		warn("hook command contains a NUL byte, skipped");
		return null;
	}

	const rawTimeout = raw["timeout"];
	const timeout = boundedHookTimeout(rawTimeout);
	if (rawTimeout !== undefined && timeout === undefined) {
		warn("hook timeout must be a finite positive number, using the default");
	} else if (typeof rawTimeout === "number" && rawTimeout > MAX_HOOK_TIMEOUT_MS) {
		warn("hook timeout exceeds " + MAX_HOOK_TIMEOUT_MS + " ms, capped");
	}
	return { type: "command", command, timeout };
}

/** Coerce one event's value (array of groups OR bare commands) into groups. */
function toGroups(
	rawList: unknown,
	event: HookEvent,
	warn: (m: string) => void,
): HookMatcherGroup[] {
	if (!Array.isArray(rawList)) {
		warn(`hooks.${event} is not an array, ignored`);
		return [];
	}
	const groups: HookMatcherGroup[] = [];
	const looseCommands: HookCommand[] = [];

	for (const entry of rawList) {
		if (!isObj(entry)) continue;

		// Shorthand: the entry is itself a hook command.
		if (entry["type"] === "command") {
			const cmd = toCommand(entry, warn);
			if (cmd) looseCommands.push(cmd);
			continue;
		}

		// Canonical: { matcher?, hooks: [...] }.
		const matcher =
			typeof entry["matcher"] === "string" ? (entry["matcher"] as string) : undefined;
		const rawHooks = entry["hooks"];
		if (!Array.isArray(rawHooks)) {
			warn(`hooks.${event} group has no 'hooks' array, skipped`);
			continue;
		}
		const cmds: HookCommand[] = [];
		for (const h of rawHooks) {
			const cmd = toCommand(h, warn);
			if (cmd) cmds.push(cmd);
		}
		if (cmds.length > 0) groups.push({ matcher, hooks: cmds });
	}

	if (looseCommands.length > 0) {
		groups.push({ hooks: looseCommands });
	}
	return groups;
}

/**
 * Build a validated HookSettings from `settings.hooks`. Unknown event keys are
 * ignored (only HOOK_EVENTS are wired). Returns {} when there is nothing usable.
 */
export function normalizeHookSettings(
	rawHooks: unknown,
	warn: (m: string) => void = (m) => process.stderr.write(`[svelka/hooks] ${m}\n`),
): HookSettings {
	if (!isObj(rawHooks)) return {};
	const out: HookSettings = {};
	for (const event of HOOK_EVENTS) {
		if (!(event in rawHooks)) continue;
		const groups = toGroups(rawHooks[event], event, warn);
		if (groups.length > 0) out[event] = groups;
	}
	// Warn (once) about configured-but-unsupported event names so a typo like
	// "PreToolUSE" doesn't silently no-op.
	for (const key of Object.keys(rawHooks)) {
		if (!HOOK_EVENTS.includes(key as HookEvent)) {
			warn(`unknown hook event '${key}', ignored`);
		}
	}
	return out;
}
