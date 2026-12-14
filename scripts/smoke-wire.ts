#!/usr/bin/env bun
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

// Fake wire binary: `whoami` reports no identity the first time so the
// auto-identity path runs `init`; `init` prints the shape ensureWireIdentity
// parses ("Agent: <hexid> @ <host>"); everything else echoes its args so the
// tests can assert the exact command line that reached the binary.
const home = mkdtempSync(join(tmpdir(), "svelka-wire-"));
const fakeBin = join(home, "wire");
writeFileSync(
	fakeBin,
	[
		"#!/bin/sh",
		'case "$1" in',
		'  whoami) echo "No identities. Run wire init." ;;',
		'  init)   echo "Agent: dead0001 @ svelka" ;;',
		'  discover) printf "%s\\n" "beeff001 @ beta [online]" "deaf0002 @ sleeper [offline]" ;;',
		'  send) case "$*" in *--emit-only*) printf \'{"id":"fake-%s","args":"%s"}\\n\' "$$" "$*" ;; *) printf "%s\\n" "$*" ;; esac ;;',
		'  post) echo "error: unrecognized subcommand" >&2; exit 2 ;;',
		'  *)      printf "%s\\n" "$*" ;;',
		"esac",
		"",
	].join("\n"),
);
chmodSync(fakeBin, 0o700);
process.env.HOME = home;
process.env.SVELKA_WIRE_BIN = fakeBin;
// Every fake binary's `post` writes the envelope it was handed here, so the
// tests can assert the exact send command line that reached transport.
process.env.SVELKA_SMOKE_POST_LOG = join(home, "last-post");
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
	writeFileSync(
		process.env.SVELKA_SMOKE_POST_LOG!,
		typeof init?.body === "string" ? init.body : "",
		"utf8",
	);
	return new Response('{"status":"accepted","delivery":"dispatched"}', { status: 200 });
}, { preconnect: originalFetch.preconnect });
const lastSendArgs = (): string => {
	try { return String(JSON.parse(readFileSync(process.env.SVELKA_SMOKE_POST_LOG!, "utf8")).args ?? ""); } catch { return ""; }
};

const { wireCommand } = await import("../src/commands/builtin/wire.ts");
const {
	wireSendTool,
	ensureWireIdentity,
	setActiveWireSession,
	resolveOnlineWireTarget,
	resolveWireTarget,
	wireIdentityName,
} = await import("../src/tools/wire.ts");
const { parseDelegation } = await import("../src/tools/wire-listener.ts");
const { buildCommandRegistry } = await import("../src/commands/index.ts");
const ctx = {} as never;

// ── /wire listen status (no spawn) ────────────────────────────────────────
// The status branch never spawns a listener, so it is safe with the fake bin.
const listenStatus = await wireCommand.execute(
	{ args: ["listen", "status"], raw: "/wire listen status" },
	ctx,
);
check(
	"/wire listen status reports OFF before any start",
	listenStatus.content.includes("Wire push mode: OFF") &&
		listenStatus.content.includes("stopped"),
);
check(
	"/wire listen with no action defaults to status",
	(
		await wireCommand.execute({ args: ["listen"], raw: "/wire listen" }, ctx)
	).content.includes("Wire push mode:"),
);

// ── auto-identity ───────────────────────────────────────────────────────────
check(
	"ensureWireIdentity creates an identity when none exists (parses init output)",
	ensureWireIdentity() === "dead0001",
);

// ── /wire send ────────────────────────────────────────────────────────────
// Bare form: no --from, so the sender is the auto-created identity.
const sentAuto = await wireCommand.execute(
	{ args: ["send", "beta", "hello", "team"], raw: "/wire send" },
	ctx,
);
check(
	"/wire send uses the auto identity as --from and forwards the rest",
	sentAuto.content.includes(
		"send --from dead0001 --to beeff001 --msg-type ask --message hello team",
	),
);

// Explicit --from pins the sender.
const sentFrom = await wireCommand.execute(
	{
		args: ["send", "--from", "alfa", "beta", "review", "this"],
		raw: "/wire send",
	},
	ctx,
);
check(
	"/wire send --from pins an explicit sender",
	sentFrom.content.includes(
		"send --from alfa --to beeff001 --msg-type ask --message review this",
	),
);

// Missing destination/message is a usage error.
const sentBad = await wireCommand.execute(
	{ args: ["send"], raw: "/wire send" },
	ctx,
);
check("/wire send with no args is a usage error", sentBad.isError === true);

// Path traversal in the destination is rejected before touching the binary.
const sentTraversal = await wireCommand.execute(
	{ args: ["send", "../../tmp", "hi"], raw: "/wire send" },
	ctx,
);
check(
	"/wire send rejects a path-traversal destination",
	sentTraversal.isError === true,
);

// ── inbox is NOT a user command ───────────────────────────────────────────
const commandNames = buildCommandRegistry()
	.all()
	.map((c) => c.name);
check("wire is registered as a product command", commandNames.includes("wire"));
const inboxAttempt = await wireCommand.execute(
	{ args: ["inbox", "beta"], raw: "/wire inbox beta" },
	ctx,
);
check(
	"/wire inbox is not a subcommand (falls through to help, no inbox call)",
	!inboxAttempt.content.includes("inbox --id"),
);
check(
	"/wire help documents inbox behavior",
	inboxAttempt.content.toLowerCase().includes("inbox"),
);
check(
	"/wire help documents push-mode listen",
	inboxAttempt.content.includes("/wire listen"),
);

// ── WireSend tool ───────────────────────────────────────────────────────────
// from is optional now; omitting it uses the auto identity.
const toolAuto = await wireSendTool.execute(
	{ to: "beta", message: "review this" },
	ctx,
);
check(
	"WireSend without 'from' uses the auto identity and defaults to ask",
	!toolAuto.isError && lastSendArgs().includes("--from dead0001 --to beeff001 --msg-type ask --message review this"),
);

setActiveWireSession({ id: "face0003" });
const toolActive = await wireSendTool.execute(
	{ to: "beta", message: "reply here" },
	ctx,
);
check(
	"WireSend uses the active listener identity so replies return to this session",
	!toolActive.isError && lastSendArgs().includes("--from face0003 --to beeff001"),
);
setActiveWireSession(null);

const toolFrom = await wireSendTool.execute(
	{ from: "alfa", to: "beta", message: "x" },
	ctx,
);
check(
	"WireSend honours an explicit 'from'",
	!toolFrom.isError && lastSendArgs().includes("--from alfa"),
);

// msgType forwards as --msg-type so the agent can delegate or reply, not only ask.
const toolDelegate = await wireSendTool.execute(
	{ to: "beta", message: "run tests", msgType: "delegate" },
	ctx,
);
check(
	"WireSend forwards msgType=delegate as --msg-type delegate",
	!toolDelegate.isError && lastSendArgs().includes("--msg-type delegate --message run tests"),
);
const toolReply = await wireSendTool.execute(
	{ to: "beta", message: "done", msgType: "reply", replyTo: "request-1" },
	ctx,
);
check(
	"WireSend forwards msgType=reply as --msg-type reply",
	!toolReply.isError && lastSendArgs().includes("--msg-type reply") && lastSendArgs().includes("--reply-to request-1"),
);
const toolBadType = await wireSendTool.execute(
	{ to: "beta", message: "x", msgType: "shout" } as never,
	ctx,
);
check("WireSend rejects an invalid msgType", toolBadType.isError === true);

const delegation = parseDelegation(
	JSON.stringify({
		task: "run tests",
		acceptance: ["exit code 0"],
		replyTo: "beeff001",
	}),
);
check(
	"parseDelegation accepts the compact task contract",
	delegation?.task === "run tests" &&
		delegation.acceptance[0] === "exit code 0" &&
		delegation.replyTo === "beeff001",
);
check(
	"parseDelegation rejects a contract without acceptance criteria",
	parseDelegation(JSON.stringify({ task: "run tests" })) === null,
);
check(
	"parseDelegation rejects malformed JSON",
	parseDelegation("not json") === null,
);

const toolNoTo = await wireSendTool.execute({ message: "x" } as never, ctx);
check("WireSend requires a destination", toolNoTo.isError === true);

// ── name resolution (send by human name, not just hex id) ────────────────
check(
	"resolveWireTarget maps a human name to its registered hex id",
	resolveWireTarget("beta") === "beeff001",
);
check(
	"resolveWireTarget passes a bare hex id through unchanged",
	resolveWireTarget("beeff001") === "beeff001",
);
check(
	"resolveOnlineWireTarget accepts a currently discovered hex id",
	resolveOnlineWireTarget("beeff001") === "beeff001",
);
let offlineIdThrew = false;
try {
	resolveOnlineWireTarget("dead0009");
} catch {
	offlineIdThrew = true;
}
check("resolveOnlineWireTarget rejects a stale direct hex id", offlineIdThrew);
let offlineNamedThrew = false;
try {
	resolveOnlineWireTarget("sleeper");
} catch {
	offlineNamedThrew = true;
}
check("resolveOnlineWireTarget rejects a discovered offline peer", offlineNamedThrew);
let unknownThrew = false;
try {
	resolveWireTarget("ghost");
} catch {
	unknownThrew = true;
}
check("resolveWireTarget rejects an unknown name", unknownThrew);
check(
	"wireIdentityName defaults to a per-process-unique nakata name and honours SVELKA_WIRE_NAME",
	(() => {
		delete process.env.SVELKA_WIRE_NAME;
		// No env: unique default so concurrent sessions don't collide on "@ nakata".
		// The default carries the working-area slug too (nakata-<dir>-<pid>),
		// so pin the invariants (nakata prefix + own pid, stable per process, env
		// honoured) rather than the exact slug, which depends on the cwd.
		const def = wireIdentityName();
		if (!def.startsWith("nakata-")) return false;
		if (!def.endsWith(`-${process.pid}`)) return false;
		// Stable within the same process.
		if (wireIdentityName() !== def) return false;
		// Explicit env still honoured verbatim.
		process.env.SVELKA_WIRE_NAME = "orion";
		const named = wireIdentityName();
		delete process.env.SVELKA_WIRE_NAME;
		return named === "orion";
	})(),
);

const toolBadTo = await wireSendTool.execute(
	{ to: "../beta", message: "x" },
	ctx,
);
check("WireSend rejects an invalid destination", toolBadTo.isError === true);

// ── WireInbox tool (agent-only, still present) ──────────────────────────────
// Autonomous-send 401 regression: WireSend used ensureWireIdentity(), whose id
// can be minted on another machine and is unregistrable here — the relay 401s
// its signature. A second fake binary refuses to register the default id
// (dead0001) but accepts a freshly init'ed one (beef0002); the sender that
// reaches `send` MUST be the fresh registered id, proving WireSend now routes
// through ensureRegisteredWireIdentity().
{
	const home2 = mkdtempSync(join(tmpdir(), "svelka-wire-reg-"));
	const fakeBin2 = join(home2, "wire");
	writeFileSync(
		fakeBin2,
		[
			"#!/bin/sh",
			'case "$1" in',
			'  whoami) echo "dead0001 @ thinkpad.local" ;;',
			'  init)   echo "Agent: beef0002 @ svelka" ;;',
			'  register) case "$*" in *dead0001*) echo "401 not registered" >&2; exit 1 ;; *) echo "Registered" ;; esac ;;',
			'  discover) printf "%s\\n" "9eee0009 @ peer9" ;;',
			'  send) printf \'{"id":"fake-%s","args":"%s"}\\n\' "$$" "$*" ;;',
			'  post) echo "error: unrecognized subcommand" >&2; exit 2 ;;',
			'  *)      printf "%s\\n" "$*" ;;',
			"esac",
			"",
		].join("\n"),
	);
	chmodSync(fakeBin2, 0o700);
	process.env.HOME = home2;
	process.env.SVELKA_WIRE_BIN = fakeBin2;
	const mod = await import(`../src/tools/wire.ts?reg=${Date.now()}`);
	const regSend = await mod.wireSendTool.execute(
		{ to: "peer9", message: "hi" },
		ctx,
	);
	check(
		"WireSend falls back to a fresh REGISTERED sender when default is unregistrable",
		!regSend.isError && lastSendArgs().includes("--from beef0002") &&
			!lastSendArgs().includes("--from dead0001"),
	);
	process.env.HOME = home;
	process.env.SVELKA_WIRE_BIN = fakeBin;
}

// preferFresh: a listener must get its OWN per-process identity, NOT the
// machine's shared whoami default. This fake registers BOTH ids successfully,
// so choosing the fresh init'd id proves preferFresh (not a register failure)
// drove the decision. SVELKA_WIRE_SHARED_IDENTITY=1 opts back into sharing.
{
	const home3 = mkdtempSync(join(tmpdir(), "wire-fresh-"));
	const fakeBin3 = join(home3, "wire");
	writeFileSync(
		fakeBin3,
		[
			"#!/bin/bash",
			'case "$1" in',
			'  whoami) echo "5ba4ed01 @ shared.local" ;;',
			'  init)   echo "Agent: f4e50001 @ svelka" ;;',
			'  register) echo "Registered" ;;',
			'  post) echo "error: unrecognized subcommand" >&2; exit 2 ;;',
			'  *) echo "" ;;',
			"esac",
		].join("\n"),
	);
	chmodSync(fakeBin3, 0o700);
	const homeOld = process.env.HOME;
	process.env.HOME = home3;
	process.env.SVELKA_WIRE_BIN = fakeBin3;
	delete process.env.SVELKA_WIRE_SHARED_IDENTITY;
	const mod = await import(`../src/tools/wire.ts?fresh=${Date.now()}`);
	const fresh = mod.ensureRegisteredWireIdentity(undefined, {
		preferFresh: true,
	});
	check(
		"preferFresh mints a per-process identity instead of reusing shared whoami",
		fresh === "f4e50001",
	);
	const reused = mod.ensureRegisteredWireIdentity(undefined);
	check(
		"without preferFresh the shared whoami identity is reused",
		reused === "5ba4ed01",
	);
	process.env.SVELKA_WIRE_SHARED_IDENTITY = "1";
	const opted = mod.ensureRegisteredWireIdentity(undefined, {
		preferFresh: true,
	});
	check(
		"SVELKA_WIRE_SHARED_IDENTITY=1 opts back into the shared identity",
		opted === "5ba4ed01",
	);
	delete process.env.SVELKA_WIRE_SHARED_IDENTITY;
	process.env.HOME = homeOld;
	process.env.SVELKA_WIRE_BIN = fakeBin;
}

// Idle-wake handler bridge: setting/detaching the wake handler is null-safe and
// never throws, so the TUI can register on mount and clear on unmount freely.
const { setWireWakeHandler } =
	await import("../src/tools/wire-listener-singleton.ts");
let wakeBridgeOk = true;
try {
	setWireWakeHandler(() => {});
	setWireWakeHandler(null);
} catch {
	wakeBridgeOk = false;
}
check("setWireWakeHandler set+detach is null-safe", wakeBridgeOk);

console.error(`\nsmoke-wire: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
