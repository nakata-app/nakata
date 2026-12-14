#!/usr/bin/env bun
// Smoke test for input deletion behaviours (post-extraction, 2026-08):
//  - keystrokes are mapped to CoreActions in src/tui2/keymap.ts and applied in
//    src/tui2/entry.ts's applyAction reducer.
//  - forward Delete (CSI 3~) maps to its own "delete-after" action, separate
//    from Backspace's "delete-before", and removes the char AFTER the cursor
//    while leaving the cursor put.
//  - mouse-drag deletion runs through the handleMouseEvent selection machine
//    (the old layout-noise findFragmentSpan helper was removed as dead code).
import { readFileSync } from "node:fs";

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

function main(): void {
	const keymap = readFileSync("src/tui2/keymap.ts", "utf8");
	const entry = readFileSync("src/tui2/entry.ts", "utf8");
	check(
		"forward Delete maps to its own delete-after action (backspace stays delete-before)",
		/case "delete":\s*\n\s*return \{ type: "delete-after" \}/.test(keymap) &&
			/case "backspace":\s*\n\s*return \{ type: "delete-before" \}/.test(keymap),
	);
	check(
		"delete-after removes the NEXT char and leaves the cursor put",
		(() => {
			const start = entry.indexOf('case "delete-after":');
			if (start < 0) return false;
			const block = entry.slice(start, entry.indexOf("break;", start));
			return (
				block.includes("input.cursor < input.text.length") &&
				block.includes("input.text.slice(0, input.cursor)") &&
				block.includes("input.text.slice(input.cursor + 1)") &&
				!block.includes("input.cursor -=") &&
				!block.includes("input.cursor +=")
			);
		})(),
	);
	check(
		"delete-before removes the PREVIOUS char and walks the cursor back",
		(() => {
			const start = entry.indexOf('case "delete-before":');
			if (start < 0) return false;
			const block = entry.slice(start, entry.indexOf("break;", start));
			return (
				block.includes("input.cursor > 0") &&
				block.includes("input.cursor -= 1")
			);
		})(),
	);
	check(
		"drag-delete runs through the handleMouseEvent selection machine",
		entry.includes("handleMouseEvent(mouseDrag,") &&
			entry.includes("const handleMouse = (mouse: ParsedMouse)"),
	);

	console.error(`\nsmoke-input-delete: ${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

main();
