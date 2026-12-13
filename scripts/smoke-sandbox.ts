#!/usr/bin/env bun
// Smoke test: sandbox resolution + Seatbelt/Docker command wrapping (plan §13),
// plus a best-effort LIVE Seatbelt execution proving write-confinement on macOS.
//
// Deterministic core (always runs): resolveSandbox factory, profile generation,
// wrap() shape, fail-closed refusal. Live core (macOS + sandbox-exec, best-effort):
// echo runs, a write inside cwd succeeds, a write OUTSIDE cwd is DENIED.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import { parseSlashCommand } from "../src/commands/parser.ts";
import type { CommandContext } from "../src/commands/types.ts";
import type { SandboxSpec } from "../src/sandbox/index.ts";
import { resolveSandbox } from "../src/sandbox/index.ts";
import { seatbeltProfile, seatbeltUnavailableReason, seatbeltWrap } from "../src/sandbox/seatbelt.ts";
import { bashTool } from "../src/tools/bash.ts";
import type { ToolContext } from "../src/tools/types.ts";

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

async function runBash(
	cwd: string,
	command: string,
	sandbox?: SandboxSpec,
): Promise<{ c: string; err: boolean }> {
	const ctx: ToolContext = { cwd, env: {}, readFileState: new Map(), sandbox };
	const r = await bashTool.execute({ command }, ctx);
	return { c: typeof r.content === "string" ? r.content : "", err: Boolean(r.isError) };
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-sbx-"));
	try {
		// ── resolveSandbox factory ──────────────────────────────────────────────
		check("disabled → null (undefined settings)", resolveSandbox(undefined) === null);
		check("disabled → null (enabled:false)", resolveSandbox({ sandbox: { enabled: false } }) === null);

		const sb = resolveSandbox({ sandbox: { enabled: true, type: "seatbelt" } });
		check("seatbelt resolves to a spec", sb !== null && sb.kind === "seatbelt");

		const dk = resolveSandbox({ sandbox: { enabled: true, type: "docker" } });
		check("docker resolves to a spec", dk !== null && dk.kind === "docker");

		const auto = resolveSandbox({ sandbox: { enabled: true, type: "auto" } });
		const expectedAuto = process.platform === "darwin" ? "seatbelt" : "docker";
		check(`auto → platform default (${expectedAuto})`, auto !== null && auto.kind === expectedAuto);

		// ── Seatbelt profile generation ─────────────────────────────────────────
		const profNoNet = seatbeltProfile(root, false);
		check("profile is SBPL v1", profNoNet.startsWith("(version 1)"));
		check("profile allows default", profNoNet.includes("(allow default)"));
		check("profile denies writes globally then re-allows", profNoNet.includes("(deny file-write*)"));
		check("profile confines writes to cwd", profNoNet.includes(`(subpath "${root}"`) || profNoNet.includes(root));
		check("profile allows a temp root", profNoNet.includes("/tmp") || profNoNet.includes("/private/var/folders"));
		check("no-network profile denies network", profNoNet.includes("(deny network*)"));

		const profNet = seatbeltProfile(root, true);
		check("allowNetwork profile does NOT deny network", !profNet.includes("(deny network*)"));

		// ── SBPL quoting: a cwd holding a double-quote or backslash must be escaped.
		// Unescaped, the quote would close the (subpath "...") literal early and
		// punch a hole in the write confinement (SBPL injection / sandbox escape).
		// Built from char codes so the source stays unambiguous about the escaping.
		const Q = String.fromCharCode(34); // "
		const BS = String.fromCharCode(92); // backslash
		const evilCwd = `/tmp/sbx${Q}esc${BS}x`; // nonexistent -> realOrSelf keeps it verbatim
		const profEvil = seatbeltProfile(evilCwd, false);
		check("profile escapes a double-quote in the cwd path (no SBPL break-out)", profEvil.includes(`${BS}${Q}`));
		check("profile escapes a backslash in the cwd path", profEvil.includes(`${BS}${BS}`));
		check("profile never emits the raw unescaped quoted cwd", !profEvil.includes(`(subpath ${Q}/tmp/sbx${Q}esc`));

		// ── device nodes stay writable (normal stdio/tty I/O must not break) ──────
		check("profile keeps /dev/null writable", profNoNet.includes(`(literal ${Q}/dev/null${Q})`));
		check("profile keeps ttys writable via a regex", profNoNet.includes(`(regex #${Q}^/dev/tty${Q})`));

		// ── seatbeltWrap: the direct export's argv contract. Platform-independent
		// (the sb.wrap path below only runs on darwin and asserts less). The bash
		// script must reach /bin/bash -c verbatim and the profile rides in -p.
		const sw = seatbeltWrap("echo hi; rm -rf /nope", root, false);
		check("seatbeltWrap targets /usr/bin/sandbox-exec", sw.file === "/usr/bin/sandbox-exec");
		check("seatbeltWrap passes -p then the SBPL profile", sw.args[0] === "-p" && sw.args[1]!.startsWith("(version 1)"));
		check("seatbeltWrap ends with /bin/bash -c <script verbatim>", sw.args[2] === "/bin/bash" && sw.args[3] === "-c" && sw.args[4] === "echo hi; rm -rf /nope");
		check("seatbeltWrap no-network profile denies network", sw.args[1]!.includes("(deny network*)"));
		check("seatbeltWrap allowNetwork=true profile omits the network deny", !seatbeltWrap("x", root, true).args[1]!.includes("(deny network*)"));

		// ── wrap() shape ──────────────────────────────────────────────────────────
		if (sb) {
			const w = sb.wrap("exec 2>&1\necho hi", root);
			check("seatbelt wrap → sandbox-exec", w.file.endsWith("sandbox-exec"));
			check("seatbelt wrap args carry -p + profile + /bin/bash -c", w.args[0] === "-p" && w.args.includes("/bin/bash") && w.args.includes("-c") && w.args.some((a) => a.includes("(version 1)")));
		}
		if (dk) {
			const w = dk.wrap("exec 2>&1\necho hi", root);
			check("docker wrap → docker", w.file.endsWith("docker"));
			check("docker wrap mounts + sets workdir cwd", w.args.includes("-v") && w.args.includes(`${root}:${root}`) && w.args.includes("-w") && w.args.includes(root));
			check("docker wrap drops network by default", w.args.includes("--network") && w.args.includes("none"));
			const wNet = (resolveSandbox({ sandbox: { enabled: true, type: "docker", allowNetwork: true } }) as SandboxSpec).wrap("x", root);
			check("docker allowNetwork → no --network none", !wNet.args.includes("none"));
			const wImg = (resolveSandbox({ sandbox: { enabled: true, type: "docker", image: "alpine:3" } }) as SandboxSpec).wrap("x", root);
			check("docker image override is honoured", wImg.args.includes("alpine:3"));
		}

		// ── fail-closed: unavailable sandbox makes Bash refuse ────────────────────
		const broken: SandboxSpec = {
			kind: "docker",
			unavailableReason: () => "docker binary not found on PATH",
			wrap: () => ({ file: "docker", args: [] }),
		};
		{
			const { c, err } = await runBash(root, "echo SHOULD_NOT_RUN", broken);
			check("unavailable sandbox → Bash refuses (fail-closed)", err && c.includes("Sandbox unavailable") && !c.includes("SHOULD_NOT_RUN"));
		}

		// ── LIVE Seatbelt execution (macOS, best-effort) ──────────────────────────
		const seatbeltReason = seatbeltUnavailableReason();
		if (seatbeltReason) {
			console.error(`  skip live-seatbelt: ${seatbeltReason}`);
		} else if (sb) {
			// Probe: can we initialise a nested sandbox here at all?
			const probe = await runBash(root, "echo SBX_PROBE_OK", sb);
			if (!probe.c.includes("SBX_PROBE_OK")) {
				console.error("  skip live-seatbelt: nested sandbox cannot initialise in this environment");
			} else {
				check("live: echo runs under seatbelt", !probe.err && probe.c.includes("SBX_PROBE_OK"));

				const inCwd = await runBash(root, "touch inside.txt && echo WROTE_INSIDE", sb);
				check("live: write INSIDE cwd succeeds", !inCwd.err && inCwd.c.includes("WROTE_INSIDE") && existsSync(join(root, "inside.txt")));

				// Write to the repository cwd (outside this temp sandbox cwd) must be DENIED.
				// Do not derive this from HOME: full verification deliberately points HOME at /private/tmp.
				const escPath = join(process.cwd(), `.svelka_sbx_escape_${process.pid}`);
const outside = await runBash(root, `touch ${escPath} && echo ESCAPED || echo BLOCKED`, sb);
const escaped = existsSync(escPath);
if (escaped) rmSync(escPath, { force: true });
				check("live: write OUTSIDE cwd is DENIED", !escaped && !outside.c.includes("ESCAPED"));
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	// ── /sandbox command (read-only status, same resolution as the Bash tool) ──
	{
		const reg = buildCommandRegistry();
		check("/sandbox command registered", reg.has("sandbox"));
		const mkctx = (settings: Record<string, unknown>): CommandContext => ({
			cwd: "/tmp",
			sessionId: "smoke",
			sessionPath: "/tmp/s.jsonl",
			model: "deepseek-v4-pro",
			settings,
			toolNames: ["Bash"],
			commands: [],
		});
		const run = async (settings: Record<string, unknown>) => {
			const p = parseSlashCommand("/sandbox");
			return dispatchCommand(reg, p!.name, p!.args, p!.raw, mkctx(settings));
		};
		const off = await run({});
		check("/sandbox: unset → disabled, no error", off.kind === "local" && off.isError !== true && /disabled/i.test(off.content));
		const on = await run({ sandbox: { enabled: true, type: "seatbelt" } });
		check("/sandbox: configured kind is named in the status", on.kind === "local" && /seatbelt/i.test(on.content));
	}

	console.error(`\nsmoke-sandbox: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
