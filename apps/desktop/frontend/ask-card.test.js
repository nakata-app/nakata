import { expect, test } from "bun:test";
import {
	answersFor,
	askFromEvent,
	keyAction,
	moveSelection,
	togglePick,
} from "./ask-card.js";

const event = {
	type: "ask_user",
	id: "q1",
	question: "Delete the build folder?",
	header: "Cleanup",
	options: [
		{ label: "Yes", description: "rm -rf dist" },
		{ label: "No" },
		{ label: "Ask later" },
	],
	multiSelect: false,
};

test("builds card state from an ask_user event", () => {
	const ask = askFromEvent(event, "run-7");
	expect(ask.runId).toBe("run-7");
	expect(ask.id).toBe("q1");
	expect(ask.options.map((o) => o.label)).toEqual(["Yes", "No", "Ask later"]);
	expect(ask.options[0].description).toBe("rm -rf dist");
	expect(ask.multi).toBe(false);
});

test("rejects malformed events instead of showing an empty card", () => {
	expect(askFromEvent({ ...event, type: "text" }, "r")).toBeNull();
	expect(askFromEvent({ ...event, id: 5 }, "r")).toBeNull();
	expect(askFromEvent({ ...event, options: [] }, "r")).toBeNull();
	expect(askFromEvent({ ...event, options: [{ label: "  " }] }, "r")).toBeNull();
});

test("digits pick, arrows move, Enter submits the highlighted option", () => {
	const ask = askFromEvent(event, "r");
	expect(keyAction(ask, "2")).toEqual({ submit: ["No"] });
	expect(keyAction(ask, "9")).toBeNull();
	const moved = keyAction(ask, "ArrowDown").next;
	expect(moved.sel).toBe(1);
	expect(keyAction(moved, "Enter")).toEqual({ submit: ["No"] });
	expect(moveSelection(ask, -1)).toBe(ask);
	expect(keyAction(ask, "Escape")).toEqual({ dismiss: true });
});

test("multi-select toggles with digits/space and submits every pick", () => {
	const ask = askFromEvent({ ...event, multiSelect: true }, "r");
	let s = keyAction(ask, "3").next;
	s = keyAction(s, "1").next;
	expect(s.picked).toEqual([0, 2]);
	expect(keyAction(s, "Enter")).toEqual({ submit: ["Yes", "Ask later"] });
	s = togglePick(s, 0);
	expect(answersFor(s)).toEqual(["Ask later"]);
	const none = keyAction(ask, " ").next;
	expect(none.picked).toEqual([0]);
});

test("multi-select with nothing picked answers the highlighted option", () => {
	const ask = moveSelection(askFromEvent({ ...event, multiSelect: true }, "r"), 1);
	expect(answersFor(ask)).toEqual(["No"]);
});

import { parsePermission } from "./ask-card.js";

test("permission asks are parsed into tool, detail and meta — even when the JSON was cut", () => {
	const full = parsePermission({
		header: "Permission",
		question: 'Allow Bash?\n{"command":"cargo check --message-format short","description":"Cargo bitişini bekle","timeout":420000}',
	});
	expect(full.tool).toBe("Bash");
	expect(full.kind).toBe("command");
	expect(full.detail).toBe("cargo check --message-format short");
	expect(full.description).toBe("Cargo bitişini bekle");
	expect(full.meta).toContain("timeout 7 min");
	const cut = parsePermission({
		header: "Permission",
		question: `Allow Bash?\n{"command":"for i in $(seq 1 60); do echo \\"x\\"; done","description":"wait","timeout":120000,"x":"${"y".repeat(400)}`,
	});
	expect(cut.detail).toContain("for i in $(seq 1 60)");
	expect(cut.detail).toContain('echo "x"');
	expect(cut.truncated).toBe(true);
	expect(parsePermission({ header: "Question", question: "Pick one" })).toBeNull();
	const edit = parsePermission({ header: "Permission", question: 'Allow Edit?\n{"file_path":"src/a.ts","old_string":"a","new_string":"b"}' });
	expect(edit.kind).toBe("file");
	expect(edit.detail).toBe("src/a.ts");
});

test("parsePermission splits off the why line", () => {
	const p = parsePermission({ header: "Permission", question: 'Allow Bash?\n{"command":"echo $(date)"}\n\nWhy: Bash is on your allow list, but this command uses command substitution ($(…)), which always asks.' });
	expect(p.input.command).toBe("echo $(date)");
	expect(p.truncated).toBe(false);
	expect(p.why).toContain("command substitution");
	const old = parsePermission({ header: "Permission", question: 'Allow Bash?\n{"command":"ls"}' });
	expect(old.why).toBe("");
});

import { withOwnAnswer } from "./ask-card.js";
test("the user's own words answer a question, or join the ticked options", () => {
	const one = { multi: false, sel: 0, picked: [], options: [{ label: "A" }, { label: "B" }] };
	expect(withOwnAnswer(one, "  Neither, use C  ")).toEqual(["Neither, use C"]);
	expect(withOwnAnswer(one, "   ")).toEqual(["A"]);
	const many = { ...one, multi: true, picked: [1] };
	expect(withOwnAnswer(many, "also D")).toEqual(["B", "also D"]);
});
