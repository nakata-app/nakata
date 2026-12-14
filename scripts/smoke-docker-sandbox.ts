#!/usr/bin/env bun
// Smoke test for src/sandbox/docker.ts: builds the `docker run` invocation that
// wraps a bash script in a throwaway container (plan §13.1 Level 2). 0 coverage
// before this. The arg construction is fully deterministic (independent of whether
// a docker daemon/binary is present), so it is pinned exactly; the binary-presence
// helpers are environment-dependent and only checked for shape + mutual consistency.
// Pins: project dir bind-mounted at the SAME absolute path, working dir set to it,
// `--network none` present iff network is disallowed, image + `/bin/bash -c <script>`
// last, script passed verbatim.

import { dockerUnavailableReason, dockerWrap } from "../src/sandbox/docker.ts";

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

const CWD = "/home/user/proj";
const SCRIPT = "echo hi && ls";

function main(): void {
	// ── network DISALLOWED: full exact arg vector ────────────────────────────────
	{
		const { file, args } = dockerWrap(SCRIPT, CWD, false);
		check("file resolves to a docker binary path", file.endsWith("docker"));
		check(
			"no-network args are exact (with --network none, default image)",
			JSON.stringify(args) ===
				JSON.stringify([
					"run", "--rm", "-i",
					"--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
					"--pids-limit", "256",
					...(typeof process.getuid === "function" && typeof process.getgid === "function" ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
					"-v", `${CWD}:${CWD}`,
					"-w", CWD,
					"--network", "none",
					"node:20-slim", "/bin/bash", "-c", SCRIPT,
				]),
		);
	}

	// ── network ALLOWED: --network none must be ABSENT ───────────────────────────
	{
		const { args } = dockerWrap(SCRIPT, CWD, true);
		check("network-allowed run omits --network", !args.includes("--network"));
		check("network-allowed run omits the 'none' network value", !args.includes("none"));
		check(
			"network-allowed args are exact (no --network, default image)",
			JSON.stringify(args) ===
				JSON.stringify([
					"run", "--rm", "-i",
					"--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
					"--pids-limit", "256",
					...(typeof process.getuid === "function" && typeof process.getgid === "function" ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
					"-v", `${CWD}:${CWD}`,
					"-w", CWD,
					"node:20-slim", "/bin/bash", "-c", SCRIPT,
				]),
		);
	}

	// ── invariants regardless of network flag ────────────────────────────────────
	{
		const { args } = dockerWrap(SCRIPT, CWD, false);
		check("container is removed on exit (--rm)", args.includes("--rm"));
		check("stdin is kept open (-i)", args.includes("-i"));
		check("project dir is bind-mounted at the same path (-v cwd:cwd)", args[args.indexOf("-v") + 1] === `${CWD}:${CWD}`);
		check("working dir is set to cwd (-w cwd)", args[args.indexOf("-w") + 1] === CWD);
		check("the bash script is the final arg, verbatim", args[args.length - 1] === SCRIPT);
		check("the script runs under /bin/bash -c", args[args.length - 3] === "/bin/bash" && args[args.length - 2] === "-c");
	}

	// ── custom image overrides the default ───────────────────────────────────────
	{
		const { args } = dockerWrap(SCRIPT, CWD, false, "alpine:3.20");
		check("a custom image is used in place of node:20-slim", args.includes("alpine:3.20") && !args.includes("node:20-slim"));
		check("the image sits right before /bin/bash", args[args.length - 4] === "alpine:3.20");
	}

	// ── special chars in the script are NOT mangled (passed as one arg) ───────────
	{
		const tricky = "echo 'a b' | grep $X; echo \"done\"";
		const { args } = dockerWrap(tricky, CWD, false);
		check("a script with quotes/pipes/vars is passed as a single verbatim arg", args[args.length - 1] === tricky);
	}

	// ── binary-presence helpers: shape + mutual consistency ──────────────────────
	{
		const reason = dockerUnavailableReason();
		check("dockerUnavailableReason is null or a string", reason === null || typeof reason === "string");
		if (reason !== null) {
			// Fail-closed contract: a non-null reason must name one of the three
			// checked conditions (missing binary / dead daemon / image not cached),
			// never a silent downgrade to an unsandboxed run.
			const known =
				reason === "docker binary not found on PATH" ||
				reason === "docker daemon is not running" ||
				reason.includes("is not available locally");
			check("the unavailable reason names a known fail-closed condition", known);
		} else {
			// docker present → dockerWrap.file should be a resolved absolute path.
			const { file } = dockerWrap(SCRIPT, CWD, false);
			check("when docker is available, file is an absolute resolved path", file.startsWith("/") && file.endsWith("docker"));
		}
	}

	console.error(`\nsmoke-docker-sandbox: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
