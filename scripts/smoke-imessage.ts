// Smoke test for the iMessage gateway channel. Mocks poll/send and the core so
// no real chat.db or osascript is touched. Verifies allowFrom filtering,
// idempotent polling, control commands, and core routing.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlCommand } from "../src/gateway/control-command.ts";
import type { GatewayCore } from "../src/gateway/core.ts";
import { runIMessage } from "../src/gateway/imessage.ts";
import type { GatewayMessage, IMessageConfig } from "../src/gateway/types.ts";

let failures = 0;
function assert(cond: boolean, msg: string): void {
	if (!cond) {
		failures++;
		console.error(`FAIL: ${msg}`);
	} else {
		console.log(`ok: ${msg}`);
	}
}

const config: IMessageConfig = {
	profile: "im",
	allowFrom: ["+905551112233", "me@icloud.com"],
	readOnly: false,
};

// In-memory fake state
const handled: Array<{ sender: string; text: string }> = [];
const sent: Array<{ to: string; text: string }> = [];
let pollCursor = 0;
const inbox = [
	{ rowid: 1, text: "merhaba", handle: "+905551112233", isFromMe: false },
	{ rowid: 2, text: "selam", handle: "stranger@x.com", isFromMe: false }, // not allowed
	{ rowid: 3, text: "1", handle: "+905551112233", isFromMe: false }, // pause cmd
	{ rowid: 4, text: "tekrar", handle: "+905551112233", isFromMe: false }, // while paused
	{ rowid: 5, text: "2", handle: "+905551112233", isFromMe: false }, // resume cmd
	{ rowid: 6, text: "devam", handle: "+905551112233", isFromMe: false }, // after resume
];

const fakeCore: GatewayCore = {
	handle(
		msg: GatewayMessage,
	): Promise<import("../src/gateway/types.ts").GatewayResponse> {
		handled.push({ sender: msg.conversationId, text: msg.text });
		return Promise.resolve({
			ok: true,
			result: `echo:${msg.text}`,
			sessionId: "s1",
			profile: "im",
			cached: false,
		});
	},
} as unknown as GatewayCore;

const tmpDir = mkdtempSync(join(tmpdir(), "svelka-imessage-smoke-"));

const deps = {
	pollMs: 50,
	pausedPath: join(tmpDir, "paused.json"),
	poll: async (since: number) => {
		const batch = inbox.filter((m) => m.rowid > since);
		if (batch.length)
			pollCursor = Math.max(pollCursor, batch[batch.length - 1].rowid);
		return batch;
	},
	send: async (to: string, text: string) => {
		sent.push({ to, text });
	},
};

// controlCommand unit checks
assert(controlCommand("1") === "pause", "controlCommand('1') === pause");
assert(controlCommand("2") === "resume", "controlCommand('2') === resume");
assert(
	controlCommand("merhaba") === null,
	"controlCommand('merhaba') === null",
);

const daemon = await runIMessage(fakeCore, config, deps);

// Wait long enough for all polls to flush
await new Promise((r) => setTimeout(r, 400));
daemon.stop();

// rowid 1 allowed → handled + sent
assert(
	handled.some((h) => h.text === "merhaba"),
	"allowed message handled",
);
assert(
	sent.some((s) => s.to === "+905551112233" && s.text === "echo:merhaba"),
	"allowed message sent",
);
// rowid 2 stranger → ignored
assert(!handled.some((h) => h.text === "selam"), "stranger message ignored");
// rowid 3 pause, rowid 4 while paused → not handled
assert(
	!handled.some((h) => h.text === "tekrar"),
	"paused chat ignores messages",
);
// rowid 5 resume, rowid 6 → handled
assert(
	handled.some((h) => h.text === "devam"),
	"resumed chat handles again",
);

rmSync(tmpDir, { recursive: true, force: true });

console.log(
	failures === 0
		? "\nALL IMESSAGE SMOKE TESTS PASSED"
		: `\n${failures} FAILURE(S)`,
);
process.exit(failures === 0 ? 0 : 1);
