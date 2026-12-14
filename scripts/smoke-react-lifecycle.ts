#!/usr/bin/env bun
import { readFileSync } from "node:fs";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) pass++;
	else {
		fail++;
		console.error(`FAIL ${name}`);
	}
}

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
