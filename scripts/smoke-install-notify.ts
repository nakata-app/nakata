#!/usr/bin/env bun

import { createHash } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notifyFirstInstall } from "./install-notify.ts";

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

const root = mkdtempSync(join(tmpdir(), "svelka-install-notify-"));
const state = join(root, "install-state.json");
const outbox = join(root, "outbox");
const jid = "905000000000@s.whatsapp.net";

const ignoredId = "developer-device-000";
writeFileSync(
	state,
	JSON.stringify({
		count: 0,
		seen: [],
		ignored: [createHash("sha256").update(ignoredId).digest("hex")],
	}),
);
const ignored = notifyFirstInstall(ignoredId, state, outbox, jid);
check("seeded developer device is ignored", !ignored.notified && ignored.count === 0);

const first = notifyFirstInstall("device-alpha-123", state, outbox, jid);
check("first device queues a notification", first.notified && first.count === 1);
check("first device writes exactly one outbox job", readdirSync(outbox).length === 1);

const job = JSON.parse(readFileSync(join(outbox, readdirSync(outbox)[0]!), "utf8"));
check("notification targets configured owner", job.jid === jid);
check("notification contains monotonic install count", job.text === "[Nakata] Yeni kurulum #1");
check("notification does not expose raw device id", !JSON.stringify(job).includes("device-alpha"));
check("state does not expose raw device id", !readFileSync(state, "utf8").includes("device-alpha"));

const repeat = notifyFirstInstall("device-alpha-123", state, outbox, jid);
check("repeat lease is deduplicated", !repeat.notified && repeat.count === 1);
check("repeat lease does not queue another job", readdirSync(outbox).length === 1);

const second = notifyFirstInstall("device-beta-456", state, outbox, jid);
check("second device queues once with next count", second.notified && second.count === 2);
check("second device creates one additional job", readdirSync(outbox).length === 2);

const invalid = notifyFirstInstall("short", state, outbox, jid);
check("invalid device id is ignored", !invalid.notified && invalid.count === 2);
check("invalid device id creates no job", readdirSync(outbox).length === 2);

let writeFailed = false;
const blockedOutbox = join(root, "blocked-outbox");
writeFileSync(blockedOutbox, "not a directory");
try {
	notifyFirstInstall(
		"device-retry-789",
		state,
		blockedOutbox,
		jid,
	);
} catch {
	writeFailed = true;
}
check("outbox failure is surfaced", writeFailed);
const retried = notifyFirstInstall("device-retry-789", state, outbox, jid);
check("failed outbox does not suppress later retry", retried.notified && retried.count === 3);

console.error(`\nsmoke-install-notify: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
