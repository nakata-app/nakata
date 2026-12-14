// macOS Seatbelt sandbox (plan §13.1 Level 1).
//
// Strategy: "allow default, then deny", the pragmatic, robust posture for a coding
// agent. A pure deny-default SBPL profile starves interpreters/build tools (they need
// dozens of mach/sysctl/file-read allows just to start), so instead we:
//   • allow everything by default (reads, exec, fork, a shell must fork),
//   • DENY file writes outside the project dir + the temp roots,
//   • DENY network unless explicitly allowed.
// This confines the two things that matter for a sandboxed shell, where it can WRITE
// and whether it can reach the NETWORK, without breaking ordinary tooling. It is
// deliberately weaker than deny-default; documented here so the tradeoff is explicit.

import { existsSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;
const STANDARD_TEMP_ROOTS = [
	"/tmp",
	"/private/tmp",
	"/var/tmp",
	"/private/var/tmp",
];
const DARWIN_USER_TEMP =
	/^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/;

/** Resolve a path through symlinks, falling back to resolving the nearest existing ancestor. */
function realOrSelf(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		const parts: string[] = [];
		let cur = p;
		while (true) {
			const parent = dirname(cur);
			if (parent === cur) return p;
			parts.unshift(cur.slice(parent === "/" ? 1 : parent.length + 1));
			cur = parent;
			try {
				return join(realpathSync(cur), ...parts);
			} catch {
				/* keep walking up until an existing ancestor resolves */
			}
		}
	}
}

/** Escape a path for an SBPL double-quoted string literal. */
function sbplQuote(p: string): string {
	if (CONTROL_CHARACTERS.test(p)) {
		throw new Error("Seatbelt path contains control characters");
	}
	return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** The temp roots a sandboxed command may write to (in addition to cwd). */
function tempWriteRoots(): string[] {
	const roots = new Set(STANDARD_TEMP_ROOTS);
	// tmpdir() can come from the environment. Only grant an existing directory
	// after checking its canonical location, including macOS's per-user T root.
	const candidate = tmpdir();
	if (isAbsolute(candidate) && !CONTROL_CHARACTERS.test(candidate)) {
		try {
			const path = realpathSync(candidate);
			const allowed =
				STANDARD_TEMP_ROOTS.some(
					(root) => path === root || path.startsWith(`${root}/`),
				) || DARWIN_USER_TEMP.test(path);
			if (
				allowed &&
				!CONTROL_CHARACTERS.test(path) &&
				statSync(path).isDirectory()
			) {
				roots.add(path);
			}
		} catch {
			// An absent or unreadable custom temp directory grants nothing.
		}
	}
	return [...roots];
}

/**
 * Build the SBPL profile string confining writes to `cwd` + temp, and (unless
 * allowNetwork) denying outbound network.
 */
export function seatbeltProfile(
	cwd: string,
	allowNetwork: boolean,
	denyWritePaths: readonly string[] = [],
): string {
	if (
		typeof cwd !== "string" ||
		!isAbsolute(cwd) ||
		CONTROL_CHARACTERS.test(cwd)
	) {
		throw new Error(
			"Seatbelt working directory must be absolute and contain no control characters",
		);
	}
	const writeRoots = [realOrSelf(cwd), ...tempWriteRoots()];
	const writeAllows = writeRoots
		.map((p) => `  (subpath "${sbplQuote(p)}")`)
		.join("\n");

	// /dev/null, /dev/stdout, /dev/stderr and ttys must stay writable for normal I/O.
	const devAllows = [
		'  (literal "/dev/null")',
		'  (literal "/dev/stdout")',
		'  (literal "/dev/stderr")',
		'  (literal "/dev/dtracehelper")',
		'  (subpath "/dev/fd")',
		'  (regex #"^/dev/tty")',
	].join("\n");

	const lines = [
		"(version 1)",
		"(allow default)",
		"",
		"; Confine writes to the project dir, temp roots, and standard device nodes.",
		"(deny file-write*)",
		"(allow file-write*",
		writeAllows,
		devAllows,
		")",
	];

	if (denyWritePaths.length > 0) {
		const denies = denyWritePaths
			.filter((p) => typeof p === "string" && isAbsolute(p) && !CONTROL_CHARACTERS.test(p))
			.map((p) => `  (subpath "${sbplQuote(realOrSelf(p))}")`);
		if (denies.length > 0) {
			lines.push(
				"",
				"; Protect out-of-band Execution Guard state & binaries from child processes.",
				"(deny file-write*",
				...denies,
				")",
			);
		}
	}

	if (!allowNetwork) {
		lines.push(
			"",
			"; No outbound network unless explicitly allowed (sandbox.allowNetwork).",
			"(deny network*)",
		);
	}

	return lines.join("\n") + "\n";
}

/** null if Seatbelt is usable on this host, else a human-readable reason. */
export function seatbeltUnavailableReason(): string | null {
	if (process.platform !== "darwin") {
		return "Seatbelt sandbox requires macOS";
	}
	if (!existsSync(SANDBOX_EXEC)) {
		return `sandbox-exec not found at ${SANDBOX_EXEC}`;
	}
	return null;
}

/**
 * Wrap a bash script into a `sandbox-exec` invocation.
 * `bashScript` is the exact string handed to `/bin/bash -c` (the caller already
 * prepends `exec 2>&1` etc.).
 */
export function seatbeltWrap(
	bashScript: string,
	cwd: string,
	allowNetwork: boolean,
	denyWritePaths: readonly string[] = [],
): { file: string; args: string[] } {
	const profile = seatbeltProfile(cwd, allowNetwork, denyWritePaths);
	return {
		file: SANDBOX_EXEC,
		args: ["-p", profile, "/bin/bash", "-c", bashScript],
	};
}
