#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { subscribeWhatsAppEvents } from "../src/tui2/shared/whatsapp-subscriptions.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) pass++;
	else {
		fail++;
		console.error(`FAIL ${name}`);
	}
}

type Listener = (...args: unknown[]) => unknown;
const listeners = new Map<string, Set<Listener>>();
const events = {
	on(name: string, listener: Listener): void {
		const bucket = listeners.get(name) ?? new Set<Listener>();
		bucket.add(listener);
		listeners.set(name, bucket);
	},
	off(name: string, listener: Listener): void {
		listeners.get(name)?.delete(listener);
	},
};
const emit = (name: string, value: unknown): void => {
	for (const listener of listeners.get(name) ?? []) listener(value);
};

let credentials = 0;
let connections = 0;
const cleanup = subscribeWhatsAppEvents(
	events,
	() => { credentials++; },
	() => { connections++; },
);

emit("creds.update", {});
emit("connection.update", { connection: "open" });
check("WhatsApp listeners receive events before cleanup", credentials === 1 && connections === 1);

cleanup();
emit("creds.update", {});
emit("connection.update", { connection: "close" });
check("WhatsApp listeners stop receiving events after cleanup", credentials === 1 && connections === 1);
check("cleanup removes both event listeners", [...listeners.values()].every((bucket) => bucket.size === 0));

const tuiSource = readFileSync(new URL("../src/tui2/shared/index.tsx", import.meta.url), "utf8");
const entrySource = readFileSync(new URL("../src/tui2/entry.ts", import.meta.url), "utf8");
// Post-extraction (2026-08): the TUI event loop moved out of a React component
// into src/tui2/entry.ts's imperative stdin handler. The old stale-closure fix
// (submitLatestRef.current = onSubmit in a useEffect) is gone because there is
// no re-render: submit() is a single long-lived closure, so keystrokes always
// reach the current handler with no ref juggling. Assert the imperative shape.
check(
	"TUI stdin handler dispatches keystrokes straight to the live submit/action closures",
	entrySource.includes("process.stdin.on(\"data\"") &&
		entrySource.includes("applyAction(action)") &&
		!entrySource.includes("submitLatestRef"),
);
check(
	"TUI imports MCP manager directly",
	tuiSource.includes('from "../../mcp/manager.ts"'),
);
check(
	"TUI imports LSP manager directly",
	tuiSource.includes('from "../../lsp/manager.ts"'),
);

console.error(`smoke-react-lifecycle: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
