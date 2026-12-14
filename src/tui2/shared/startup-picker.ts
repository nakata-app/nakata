import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PERMISSION_MODES, type PermissionMode } from "../../permission/types.ts";
import { atomicWriteFile } from "../../utils/atomic-write.ts";
import { getConfigHomeDir } from "../../utils/envUtils.ts";

export type StartupSurface = "lean" | "full";

export interface StartupSelection {
	surface: StartupSurface;
	permissionMode: PermissionMode;
	/** When the taste axis is shown (unscanned sessions accumulated), whether to
	 *  learn coding taste from prior sessions on start. undefined = axis not shown
	 *  / no decision needed. */
	learnFromHistory?: boolean;
}

export const TUI_PERMISSION_MODE_ORDER = [
	"autoMode",
	"plan",
	"bypassPermissions",
] as const satisfies readonly PermissionMode[];

export function nextTuiPermissionMode(mode: PermissionMode): PermissionMode {
	const index = TUI_PERMISSION_MODE_ORDER.indexOf(
		mode as (typeof TUI_PERMISSION_MODE_ORDER)[number],
	);
	return TUI_PERMISSION_MODE_ORDER[
		(index + 1) % TUI_PERMISSION_MODE_ORDER.length
	]!;
}

export function explicitPermissionMode(
	args: string[] = process.argv.slice(2),
): PermissionMode | undefined {
	if (args.includes("--dangerously-skip-permissions"))
		return "bypassPermissions";
	const index = args.indexOf("--permission-mode");
	const value = index >= 0 ? args[index + 1] : undefined;
	return PERMISSION_MODES.find((mode) => mode === value);
}

export function hasExplicitStartupChoice(
	args: string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return (
		args.includes("--lean") ||
		args.includes("--full") ||
		explicitPermissionMode(args) !== undefined ||
		args.includes("--auto") ||
		args.includes("--auto-mode") ||
		env.SVELKA_LEAN !== undefined ||
		env.SVELKA_PERMISSION_MODE !== undefined ||
		env.SVELKA_AUTO_MODE !== undefined
	);
}

/** A resumed launch continues the previous session, so it must not re-ask for
 *  the surface and permission mode. */
export function isStartupResume(
	args: string[] = process.argv.slice(2),
): boolean {
	return (
		args.includes("--resume") ||
		args.includes("-r") ||
		args.includes("--conversation") ||
		args.includes("--continue") ||
		args.includes("-c")
	);
}

export function shouldShowStartupPicker(
	args: string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !hasExplicitStartupChoice(args, env) && !isStartupResume(args);
}

export function applyStartupSelection(
	selection: StartupSelection,
	env: NodeJS.ProcessEnv = process.env,
): void {
	env.SVELKA_LEAN = selection.surface === "lean" ? "1" : "0";
	env.SVELKA_PERMISSION_MODE = selection.permissionMode;
	if (selection.learnFromHistory) env.SVELKA_LEARN_ON_START = "1";
}

export function serializeStartupSelection(selection: StartupSelection): string {
	return `${selection.surface}\t${selection.permissionMode}\n`;
}

/** Last persisted picker choices, so a resumed launch can continue with the
 *  same surface and permission mode without prompting. */
export function readStartupSelection(
	filePath = join(getConfigHomeDir(), "startup-selection"),
): StartupSelection | undefined {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
	const [surface, permissionMode] = raw.split("\n")[0]!.split("\t");
	if (surface !== "lean" && surface !== "full") return undefined;
	if (!PERMISSION_MODES.includes(permissionMode as PermissionMode)) return undefined;
	return { surface, permissionMode: permissionMode as PermissionMode };
}

/** Preserve the user's picker choices so SIGKILL recovery can bypass the picker. */
export function persistStartupSelection(
	selection: StartupSelection,
	filePath = join(getConfigHomeDir(), "startup-selection"),
): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	// Recovery state is a private preference leaf. Atomic sibling+rename prevents
	// a pre-created symlink from redirecting this normal TUI write into an
	// unrelated target while preserving the 0600 private-state posture.
	atomicWriteFile(filePath, serializeStartupSelection(selection), { replaceSymlink: true });
}

const INFO_STARTUP_LOG_RE = /^\[(?:cmd|profile|tiered|auto)\]\s+(?:loaded\b|resumed\b|core surface\b)/i;
const PROFILE_STARTUP_LOG_RE = /^\[profile\]\s/i;
const STARTUP_ISSUE_WORD_RE = /(?<![-/])\b(?:failed|error|skipped)\b(?![-/])/i;

/**
 * Decide whether a `buildTuiRuntime` startup log line should print to stderr
 * between the startup picker and the welcome screen.
 *
 * Pure inventory banners (e.g. `[cmd] loaded 83 skill(s): ... /verified-error-taxonomy`)
 * and hyphenated/slashed identifiers containing "error"/"failed"/"skipped" must
 * never flash raw text onto the cleared terminal before the TUI paints.
 */
export function shouldSurfaceStartupLog(msg: string): boolean {
	if (INFO_STARTUP_LOG_RE.test(msg) || PROFILE_STARTUP_LOG_RE.test(msg)) return false;
	return STARTUP_ISSUE_WORD_RE.test(msg);
}
