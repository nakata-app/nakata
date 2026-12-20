import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireCommand } from "./wire.ts";
import { ensureThread, recordMessage } from "../../tools/wire-message-ledger.ts";

// wire-message-ledger.ts/wire-outbox.ts default their `home` param to
// runtimeHome() (SVELKA_RUNTIME_HOME || os.homedir()), the same profile-aware
// convention the rest of the codebase uses (auth/store.ts, config/settings.ts,
// skill-manage.ts, ...). Mutating process.env.HOME at runtime does NOT work
// under Bun: unlike Node, Bun's os.homedir() is resolved once at process
// startup and does not observe a later `process.env.HOME = ...` assignment,
// so the command under test would keep reading the real HOME instead of the
// test's tmpdir. SVELKA_RUNTIME_HOME is read fresh on every runtimeHome()
// call, so it is the correct (and only working) lever here.
const origRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const origNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
// nakataEnv prefers NAKATA_* over SVELKA_*, so both must be redirected or
// the ledger keeps reading the real ~/.nakata on machines that export it.
afterEach(() => {
	if (origRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = origRuntimeHome;
	if (origNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = origNakataRuntimeHome;
});

function setHome(): string {
	const h = mkdtempSync(join(tmpdir(), "wire-ledger-cmd-"));
	process.env.SVELKA_RUNTIME_HOME = h;
	process.env.NAKATA_RUNTIME_HOME = h;
	return h;
}

const ctx = {} as never;

describe("/wire ledger: observability surface", () => {
	test("with nothing unresolved, reports a clean outbox", async () => {
		setHome();
		const res = await wireCommand.execute({ args: ["ledger"], raw: "/wire ledger" }, ctx);
		expect(res.content).toContain("nothing unresolved");
	});

	test("/wire ledger <id> reports a message's full lifecycle state", async () => {
		const home = setHome();
		const now = Date.now();
		recordMessage(
			{
				id: "msg-obs-1",
				threadId: "thread-obs-1",
				from: "aaaa0001",
				to: "bbbb0002",
				kind: "ask",
				text: "check the failing test",
				state: "working",
				replyOwnerSession: "sess-A",
				replyOwnerLeaseExpiresAt: now + 60_000,
				retryCount: 1,
				createdAt: now,
				updatedAt: now,
			},
			home,
		);
		const res = await wireCommand.execute({ args: ["ledger", "msg-obs-1"], raw: "/wire ledger msg-obs-1" }, ctx);
		expect(res.content).toContain("state:        working");
		expect(res.content).toContain("reply owner:  sess-A");
		expect(res.content).toContain("retry count:  1");
	});

	test("/wire ledger <unknown id> reports no record found, not an error or empty string", async () => {
		setHome();
		const res = await wireCommand.execute({ args: ["ledger", "never-existed"], raw: "/wire ledger never-existed" }, ctx);
		expect(res.content).toContain("No ledger record found");
	});

	test("/wire ledger thread <id> lists every message under that thread with its objective", async () => {
		const home = setHome();
		ensureThread("thread-obs-2", "verify a claim", "aaaa0001", ["aaaa0001", "sess-A", "sess-B"], home);
		const now = Date.now();
		recordMessage(
			{ id: "m1", threadId: "thread-obs-2", from: "aaaa0001", to: "sess-A", kind: "ask", text: "x", state: "answered", retryCount: 0, createdAt: now, updatedAt: now },
			home,
		);
		recordMessage(
			{ id: "m2", threadId: "thread-obs-2", from: "aaaa0001", to: "sess-B", kind: "ask", text: "x", state: "agent_acknowledged", retryCount: 0, createdAt: now, updatedAt: now },
			home,
		);
		const res = await wireCommand.execute(
			{ args: ["ledger", "thread", "thread-obs-2"], raw: "/wire ledger thread thread-obs-2" },
			ctx,
		);
		expect(res.content).toContain("verify a claim");
		expect(res.content).toContain("[answered] aaaa0001 -> sess-A");
		expect(res.content).toContain("[agent_acknowledged] aaaa0001 -> sess-B");
	});

	test("/wire ledger thread <unknown id> reports no thread found", async () => {
		setHome();
		const res = await wireCommand.execute(
			{ args: ["ledger", "thread", "never-existed"], raw: "/wire ledger thread never-existed" },
			ctx,
		);
		expect(res.content).toContain("No thread found");
	});

	test("/wire help documents the ledger subcommand", async () => {
		setHome();
		// Empty args (`/wire` alone) opens the interactive arrow-key picker
		// (showWirePicker(), TTY-only) instead of returning help text, see
		// scripts/smoke-wire.ts's own "inbox is not a subcommand" cases, which
		// reach the same help/default branch via an UNKNOWN non-empty subcommand
		// instead. Do the same here so this test does not hang waiting on a
		// picker with no TTY input.
		const res = await wireCommand.execute({ args: ["not-a-real-subcommand"], raw: "/wire not-a-real-subcommand" }, ctx);
		expect(res.content).toContain("/wire ledger");
	});
});
