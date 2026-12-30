// Smoke test for the hook subsystem (no provider / no network).
// Covers: matcher logic, settings normalization, the command runner against
// REAL subprocesses, and HookManager aggregation (block / approve / context /
// timeout / matcher selection). Exits 0 only if every assertion passes.

import { existsSync, rmSync } from "node:fs";
import { normalizeHookSettings } from "../src/hooks/config.ts";
import { HookManager } from "../src/hooks/manager.ts";
import { matchesTool } from "../src/hooks/matcher.ts";
import { runHookCommand } from "../src/hooks/runner.ts";
import type { HookSettings } from "../src/hooks/types.ts";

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

const ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	HOME: process.env.HOME ?? "/tmp",
};
// Anonymous inferred type (assignable to Record<string, unknown>, a named
// interface would not be) so it can be passed straight to runHookCommand.
const BASE = {
	session_id: "smoke",
	transcript_path: "/tmp/smoke.jsonl",
	cwd: "/tmp",
	hook_event_name: "PreToolUse" as const,
};

async function main(): Promise<void> {
	// ── 1. matchesTool ─────────────────────────────────────────────────────────
	console.error("[1] matchesTool");
	check("'*' matches anything", matchesTool("*", "Bash"));
	check("undefined matches anything", matchesTool(undefined, "Read"));
	check("'' matches anything", matchesTool("", "Edit"));
	check("'Edit|Write' matches Edit", matchesTool("Edit|Write", "Edit"));
	check("'Edit|Write' matches Write", matchesTool("Edit|Write", "Write"));
	check("'Edit|Write' rejects Read", !matchesTool("Edit|Write", "Read"));
	check("anchored: 'Edit' rejects 'EditFoo'", !matchesTool("Edit", "EditFoo"));
	// The start anchor (^) was only proven indirectly; pin the prefix case too,
	// so dropping ^ from `^(?:...)$` would fail here (not just on a suffix).
	check("anchored: 'Edit' rejects 'FooEdit'", !matchesTool("Edit", "FooEdit"));
	// The (?:...) grouping is load-bearing: without it `^Edit|Write$` parses as
	// "starts with Edit" OR "ends with Write", so a hook scoped to Edit|Write
	// would silently fire on EditServer / GitWrite. These two cases distinguish
	// the correct grouped anchor from that scope-creep bug; the matches/rejects
	// checks above pass under both forms, so they cannot.
	check(
		"grouped anchor: 'Edit|Write' rejects 'EditFoo' (not just prefix)",
		!matchesTool("Edit|Write", "EditFoo"),
	);
	check(
		"grouped anchor: 'Edit|Write' rejects 'FooWrite' (not just suffix)",
		!matchesTool("Edit|Write", "FooWrite"),
	);
	check(
		"'Notebook.*' matches NotebookEdit",
		matchesTool("Notebook.*", "NotebookEdit"),
	);
	check("invalid regex '(' falls back to exact", matchesTool("(", "("));
	check("invalid regex '(' rejects others", !matchesTool("(", "Bash"));
	const longMatcher = "a".repeat(300); // > MAX_MATCHER_LEN → ReDoS guard
	check(
		"over-long matcher → exact match only",
		matchesTool(longMatcher, longMatcher),
	);
	check("over-long matcher rejects others", !matchesTool(longMatcher, "Bash"));

	// ── 2. normalizeHookSettings ───────────────────────────────────────────────
	console.error("[2] normalizeHookSettings");
	const warns: string[] = [];
	const warn = (m: string) => warns.push(m);
	const norm = normalizeHookSettings(
		{
			PreToolUse: [
				{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] },
			],
			Stop: [{ type: "command", command: "echo bye" }], // shorthand
			PostToolUse: [
				{ matcher: "Read", hooks: [{ type: "prompt", command: "x" }] }, // unsupported type
			],
			Bogus: [{ type: "command", command: "no" }], // unknown event
		},
		warn,
	);
	check("PreToolUse group kept", norm.PreToolUse?.length === 1);
	check(
		"PreToolUse matcher preserved",
		norm.PreToolUse?.[0]?.matcher === "Bash",
	);
	check("Stop shorthand wrapped into a group", norm.Stop?.length === 1);
	check(
		"Stop command captured",
		norm.Stop?.[0]?.hooks[0]?.command === "echo bye",
	);
	check(
		"unsupported 'prompt' type dropped (PostToolUse empty)",
		norm.PostToolUse === undefined,
	);
	check(
		"unknown event 'Bogus' ignored",
		(norm as Record<string, unknown>)["Bogus"] === undefined,
	);
	check("warnings emitted for bad entries", warns.length >= 2);
	check(
		"non-object hooks → {}",
		Object.keys(normalizeHookSettings(null)).length === 0,
	);

	// ── 2b. normalizeHookSettings: the per-field guards the block above never pins.
	// Settings are USER-SUPPLIED (a security boundary): these guards decide whether
	// a hook, its timeout, and its matcher survive. All probe-verified.
	const parseHooks = (cfg: unknown) => normalizeHookSettings(cfg, () => {});
	{
		// timeout survives ONLY as a positive number; anything else drops to no key.
		const pos = parseHooks({
			PreToolUse: [
				{ hooks: [{ type: "command", command: "c", timeout: 5000 }] },
			],
		});
		check(
			"timeout: a positive number is preserved",
			pos.PreToolUse?.[0]?.hooks[0]?.timeout === 5000,
		);
		const zero = parseHooks({
			PreToolUse: [{ hooks: [{ type: "command", command: "c", timeout: 0 }] }],
		});
		check(
			"timeout: zero/negative is dropped (>0 guard)",
			zero.PreToolUse?.[0]?.hooks[0]?.timeout === undefined,
		);
		const str = parseHooks({
			PreToolUse: [
				{ hooks: [{ type: "command", command: "c", timeout: "9" }] },
			],
		});
		check(
			"timeout: a non-number is dropped (typeof guard)",
			str.PreToolUse?.[0]?.hooks[0]?.timeout === undefined,
		);
	}
	{
		// A non-string matcher coerces to undefined, but the group still survives
		// (matcher-less = matches every tool). Only string matchers were tested.
		const m = parseHooks({
			PreToolUse: [
				{ matcher: 123, hooks: [{ type: "command", command: "c" }] },
			],
		});
		check(
			"matcher: a non-string matcher becomes undefined but the group is kept",
			m.PreToolUse?.length === 1 && m.PreToolUse[0]?.matcher === undefined,
		);
	}
	{
		// Canonical groups + a bare shorthand command in the SAME event: the loose
		// command is wrapped in one matcher-less group APPENDED AFTER the canonical
		// groups. Only all-shorthand and all-canonical shapes were tested.
		const g = parseHooks({
			PreToolUse: [
				{ matcher: "Bash", hooks: [{ type: "command", command: "A" }] },
				{ type: "command", command: "B" },
			],
		}).PreToolUse;
		check(
			"mixed canonical+shorthand: loose command appended as a trailing matcher-less group",
			g?.length === 2 &&
				g[0]?.matcher === "Bash" &&
				g[1]?.matcher === undefined &&
				g[1]?.hooks[0]?.command === "B",
		);
	}
	{
		// A whitespace-only command is rejected (no blank command ever spawns); with
		// the only hook gone, the group and the whole event vanish.
		const ws = parseHooks({
			PreToolUse: [{ hooks: [{ type: "command", command: "   " }] }],
		});
		check(
			"a whitespace-only command is dropped (event becomes empty)",
			ws.PreToolUse === undefined,
		);
	}
	{
		// An event whose value is not an array is ignored (distinct guard from the
		// top-level non-object case already tested).
		const na = parseHooks({ PreToolUse: { type: "command", command: "c" } });
		check("a non-array event value is ignored", na.PreToolUse === undefined);
	}

	// ── 3. runHookCommand (real subprocesses) ──────────────────────────────────
	console.error("[3] runHookCommand");
	const jsonRes = await runHookCommand(
		{
			type: "command",
			command: `printf '%s' '{"decision":"block","reason":"nope"}'`,
		},
		BASE,
		{ cwd: "/tmp", env: ENV },
	);
	check("json stdout parsed", jsonRes.json?.decision === "block");
	check("json exit 0", jsonRes.exitCode === 0);

	const exit2 = await runHookCommand(
		{ type: "command", command: `echo "blocked here" 1>&2; exit 2` },
		BASE,
		{ cwd: "/tmp", env: ENV },
	);
	check("exit 2 captured", exit2.exitCode === 2);
	check("exit 2 stderr captured", exit2.stderr.includes("blocked here"));

	const timed = await runHookCommand(
		{ type: "command", command: `sleep 2`, timeout: 150 },
		BASE,
		{ cwd: "/tmp", env: ENV },
	);
	check("timeout enforced", timed.timedOut === true);

	const stdinEcho = await runHookCommand(
		{ type: "command", command: `cat` }, // echoes the JSON payload we pipe in
		BASE,
		{ cwd: "/tmp", env: ENV },
	);
	check(
		"event payload delivered on stdin",
		stdinEcho.stdout.includes('"hook_event_name":"PreToolUse"'),
	);

	// ── 4. HookManager aggregation ─────────────────────────────────────────────
	console.error("[4] HookManager");
	const mk = (settings: HookSettings) =>
		new HookManager({
			settings,
			cwd: "/tmp",
			env: ENV,
			sessionId: "smoke",
			transcriptPath: "/tmp/smoke.jsonl",
			onMessage: () => {},
		});

	// 4a. PreToolUse block via exit 2, matcher-scoped to Bash.
	const mgrBlock = mk({
		PreToolUse: [
			{
				matcher: "Bash",
				hooks: [{ type: "command", command: `echo "no bash" 1>&2; exit 2` }],
			},
		],
	});
	const oBash = await mgrBlock.run(
		"PreToolUse",
		{ tool_name: "Bash", tool_input: {} },
		"Bash",
	);
	check("PreToolUse blocked for Bash", oBash.blocked === true);
	check("block reason surfaced", (oBash.reason ?? "").includes("no bash"));
	const oRead = await mgrBlock.run(
		"PreToolUse",
		{ tool_name: "Read", tool_input: {} },
		"Read",
	);
	check("matcher excludes Read (not blocked)", oRead.blocked === false);

	// 4b. PreToolUse approve via permissionDecision.
	const mgrAllow = mk({
		PreToolUse: [
			{
				hooks: [
					{
						type: "command",
						command: `printf '%s' '{"hookSpecificOutput":{"permissionDecision":"allow"}}'`,
					},
				],
			},
		],
	});
	const oAllow = await mgrAllow.run(
		"PreToolUse",
		{ tool_name: "Bash", tool_input: {} },
		"Bash",
	);
	check(
		"PreToolUse approved",
		oAllow.approved === true && oAllow.blocked === false,
	);

	// 4c. UserPromptSubmit plain stdout → additionalContext.
	const mgrCtx = mk({
		UserPromptSubmit: [
			{ hooks: [{ type: "command", command: `printf '%s' 'EXTRA-CTX'` }] },
		],
	});
	const oCtx = await mgrCtx.run("UserPromptSubmit", { prompt: "hi" });
	check(
		"UserPromptSubmit additionalContext captured",
		oCtx.additionalContext === "EXTRA-CTX",
	);

	// Matching hooks for one event must launch together. Use a file barrier rather
	// than a wall-clock threshold: under a loaded full-suite run, process startup can
	// exceed an arbitrary latency budget even when hooks are genuinely concurrent.
	// If these hooks ever become sequential, the first process times out waiting for
	// the second marker and the exact folded context assertion fails deterministically.
	const barrierBase = `/tmp/svelka-hooks-parallel-${process.pid}-${Date.now()}`;
	const barrierFirst = `${barrierBase}.first`;
	const barrierSecond = `${barrierBase}.second`;
	const barrierCommand = (own: string, peer: string, text: string): string =>
		`touch '${own}'; i=0; while [ ! -e '${peer}' ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done; [ -e '${peer}' ] || exit 23; printf '%s' '${text}'`;
	const mgrParallel = mk({
		UserPromptSubmit: [
			{
				hooks: [
					{ type: "command", command: barrierCommand(barrierFirst, barrierSecond, "FIRST") },
					{ type: "command", command: barrierCommand(barrierSecond, barrierFirst, "SECOND") },
				],
			},
		],
	});
	const oParallel = await mgrParallel.run("UserPromptSubmit", { prompt: "hi" });
	rmSync(barrierFirst, { force: true });
	rmSync(barrierSecond, { force: true });
	check(
		"matching UserPromptSubmit hooks run concurrently and fold in declaration order",
		oParallel.additionalContext === "FIRST\nSECOND",
	);

  // 4c2. peer activity from env is injected into the hook stdin payload.
  // Hook reads stdin JSON and echoes peer_activity as additionalContext.
  const mgrPeer = new HookManager({
    settings: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);process.stdout.write(JSON.stringify({hookSpecificOutput:{additionalContext:j.peer_activity||''}}))})"` }] }] },
    cwd: "/tmp",
    env: {
      ...ENV,
      SVELKA_PEER_ACTIVITY: "Peer aktivitesi (son 15dk, aynı proje):\n • 9c8b7a32 (claude) ~2dk önce: edit: .zshrc",
    },
    sessionId: "smoke",
    transcriptPath: "/tmp/smoke.jsonl",
    onMessage: () => {},
  });
  const oPeer = await mgrPeer.run("UserPromptSubmit", { prompt: "hi" });
  console.log("oPeer.additionalContext:", oPeer.additionalContext);
  check(
    "UserPromptSubmit stdin includes peer_activity from env",
    !!oPeer.additionalContext?.includes("Peer aktivitesi")
  );

	// 4d. continue=false → stop requested.
	const mgrStop = mk({
		Stop: [
			{
				hooks: [
					{
						type: "command",
						command: `printf '%s' '{"continue":false,"stopReason":"halt"}'`,
					},
				],
			},
		],
	});
	const oStop = await mgrStop.run("Stop", { stop_hook_active: false });
	check(
		"continue=false sets stop",
		oStop.stop === true && oStop.stopReason === "halt",
	);

	// 4e. empty settings → no-op outcome.
	const mgrEmpty = mk({});
	check("hasAnyHooks false on empty", mgrEmpty.hasAnyHooks === false);
	const oEmpty = await mgrEmpty.run(
		"PreToolUse",
		{ tool_name: "Read", tool_input: {} },
		"Read",
	);
	check(
		"empty manager: not blocked",
		!oEmpty.blocked && !oEmpty.approved && oEmpty.messages.length === 0,
	);

	// 4f. non-blocking non-zero exit → diagnostic message, not a block.
	const mgrErr = mk({
		PostToolUse: [
			{ hooks: [{ type: "command", command: `echo "warn" 1>&2; exit 3` }] },
		],
	});
	const oErr = await mgrErr.run(
		"PostToolUse",
		{ tool_name: "Read", tool_input: {}, tool_response: { content: "" } },
		"Read",
	);
	check("exit 3 not blocking", oErr.blocked === false);
	check(
		"exit 3 surfaced as message",
		oErr.messages.some((m) => m.includes("exit 3")),
	);

	// 4g. legacy `decision: "approve"` channel folds to approved.
	const mgrApprove = mk({
		PreToolUse: [
			{
				hooks: [
					{ type: "command", command: `printf '%s' '{"decision":"approve"}'` },
				],
			},
		],
	});
	const oApprove = await mgrApprove.run(
		"PreToolUse",
		{ tool_name: "Bash", tool_input: {} },
		"Bash",
	);
	check(
		"legacy decision:approve → approved",
		oApprove.approved === true && oApprove.blocked === false,
	);

	// 4h. reason de-dup: exit 2 (empty stderr) + json block with the SAME reason.
	const mgrDup = mk({
		PreToolUse: [
			{
				hooks: [
					{
						type: "command",
						command: `printf '%s' '{"decision":"block","reason":"SAME"}'; exit 2`,
					},
				],
			},
		],
	});
	const oDup = await mgrDup.run(
		"PreToolUse",
		{ tool_name: "Bash", tool_input: {} },
		"Bash",
	);
	check("dedupe: blocked", oDup.blocked === true);
	check("dedupe: reason not doubled", oDup.reason === "SAME");

	// ── 5. runner hardening (review fixes) ─────────────────────────────────────
	console.error("[5] runner hardening");

	// 5a. process-GROUP kill: a backgrounded grandchild must die with the group.
	const GK = "/tmp/svelka-hooks-groupkill.marker";
	try {
		rmSync(GK, { force: true });
	} catch {}
	const gk = await runHookCommand(
		{
			type: "command",
			command: `( sleep 1; printf X > ${GK} ) & sleep 5`,
			timeout: 200,
		},
		BASE,
		{ cwd: "/tmp", env: ENV },
	);
	check("group-kill: timed out", gk.timedOut === true);
	await new Promise((r) => setTimeout(r, 1600)); // outlive the grandchild's sleep 1
	check("group-kill: backgrounded grandchild did NOT survive", !existsSync(GK));
	try {
		rmSync(GK, { force: true });
	} catch {}

	// 5b. byte cap: a runaway hook is truncated, not buffered unbounded.
	const trunc = await runHookCommand(
		{
			type: "command",
			command: `awk 'BEGIN{s="";for(i=0;i<4096;i++)s=s"a";for(i=0;i<2700;i++)printf"%s",s}'`,
			timeout: 15000,
		},
		BASE,
		{ cwd: "/tmp", env: ENV },
	);
	check("byte-cap: truncated flag set", trunc.truncated === true);
	check(
		"byte-cap: stdout bounded (~10MB)",
		trunc.stdout.length <= 10 * 1024 * 1024 + 1024 * 1024,
	);
	check(
		"byte-cap: structured output ignored when truncated",
		trunc.json === undefined,
	);

	// 5c. abort mid-run is reported distinctly (not a clean empty exit).
	const ac2 = new AbortController();
	const abortedP = runHookCommand(
		{ type: "command", command: `sleep 5` },
		BASE,
		{
			cwd: "/tmp",
			env: ENV,
			signal: ac2.signal,
		},
	);
	setTimeout(() => ac2.abort(), 100);
	const abortedRes = await abortedP;
	check("abort: aborted flag set", abortedRes.aborted === true);
	check("abort: not mislabelled as timeout", abortedRes.timedOut === false);

	// 5d. UTF-8 split across chunk boundaries is not corrupted (StringDecoder).
	const uni = await runHookCommand(
		{
			type: "command",
			command: `awk 'BEGIN{for(i=0;i<100000;i++)printf "€"}'`,
			timeout: 8000,
		},
		BASE,
		{ cwd: "/tmp", env: ENV },
	);
	check("utf8: no U+FFFD replacement chars", !uni.stdout.includes("�"));
	check(
		"utf8: all 100000 multibyte chars intact",
		uni.stdout.length === 100000,
	);

	// ── summary ────────────────────────────────────────────────────────────────
	console.error(`\n[smoke-hooks] ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(
		`[smoke-hooks] FATAL ${err instanceof Error ? err.stack : String(err)}`,
	);
	process.exit(1);
});
