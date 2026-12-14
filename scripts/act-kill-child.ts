// Child process for the Act v0 kill/restart harness. Opens an Act, records N
// events under a caller-provided HOME+cwd+sessionId+id, prints the act id, then
// blocks forever so the PARENT test can SIGKILL it at a controlled point (a real
// process-boundary crash, not an in-memory second store). Everything committed
// before the kill must be recoverable from disk by a fresh process.
//
// Usage: bun scripts/act-kill-child.ts <home> <cwd> <sessionId> <actId> <events>

import { ActStore } from "../src/act/store.ts";

async function main(): Promise<void> {
	const [home, cwd, sessionId, actId, eventsRaw] = process.argv.slice(2);
	if (!home || !cwd || !sessionId || !actId) {
		process.stderr.write("missing args\n");
		process.exit(2);
	}
	const events = Number(eventsRaw ?? "0");
	const store = new ActStore(cwd, home);
	store.open({ sessionId, goal: "kill-harness goal", id: actId });
	for (let i = 0; i < events; i++) {
		store.record(actId, { step: i });
	}
	// Signal readiness to the parent, then block until SIGKILL.
	process.stdout.write("READY\n");
	// Never resolve — the parent kills us here. A timeout is a safety net so a
	// stuck test cannot leave an orphan forever.
	await new Promise((resolve) => setTimeout(resolve, 60_000));
	process.exit(0);
}

void main();
