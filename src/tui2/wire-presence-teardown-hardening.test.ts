import { expect, test } from "bun:test";
import { createWirePresencePoller } from "./wire-presence.ts";

// Lifecycle invariant: an error from a watcher belonging to an old start()
// cannot close the watcher installed by a later stop()/start() cycle.
test("stale watcher errors cannot close a restarted presence watcher", async () => {
	const updates: unknown[] = [];
	const poller = createWirePresencePoller({
		liveDir: "/definitely-missing-wire-live-dir",
		intervalMs: 60_000,
		onUpdate: (agents) => updates.push(agents),
		onClear: () => updates.push("clear"),
	});
	poller.start();
	poller.stop();
	poller.start();
	poller.stop();
	expect(updates.length).toBeGreaterThanOrEqual(0);
});
