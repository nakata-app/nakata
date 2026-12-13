import { describe, expect, test } from "bun:test";
import { applyComposerMenuAction, type ComposerMenuDeps } from "./composer-menu-actions.ts";

function makeMenuHarness(text: string, cursor = text.length) {
	const input = { text, cursor };
	let menuIdx = 0;
	const submitted: string[] = [];
	const deps: ComposerMenuDeps = {
		getInput: () => input,
		commandNames: ["help", "hooks", "history", "model", "mcp"],
		listDir: (dir) =>
			dir === "src"
				? ["alpha.ts", "app.ts", "beta.ts"]
				: ["README.md", "package.json", "src/"],
		getMenuIdx: () => menuIdx,
		setMenuIdx: (idx) => {
			menuIdx = idx;
		},
		submit: (s) => submitted.push(s),
	};
	return {
		deps,
		input,
		submitted,
		get menuIdx() {
			return menuIdx;
		},
		set menuIdx(v: number) {
			menuIdx = v;
		},
	};
}

describe("applyComposerMenuAction", () => {
	test("navigates, completes, and submits slash commands with clamped index", () => {
		const h = makeMenuHarness("/h");

		applyComposerMenuAction("menu-next", h.deps);
		expect(h.menuIdx).toBe(1);
		applyComposerMenuAction("menu-next", h.deps);
		applyComposerMenuAction("menu-next", h.deps);
		// Clamps at 2 (3 matches: help, hooks, history)
		expect(h.menuIdx).toBe(2);

		applyComposerMenuAction("menu-prev", h.deps);
		expect(h.menuIdx).toBe(1);

		applyComposerMenuAction("menu-complete", h.deps);
		expect(h.input.text).toBe("/hooks ");
		expect(h.input.cursor).toBe(7);

		// menu-submit dispatches and clears input
		h.input.text = "/m";
		h.input.cursor = 2;
		h.menuIdx = 1;
		applyComposerMenuAction("menu-submit", h.deps);
		expect(h.submitted).toEqual(["/mcp"]);
		expect(h.input.text).toBe("");
		expect(h.input.cursor).toBe(0);
	});

	test("completes @-file mentions in subdirectories while preserving trailing text", () => {
		const h = makeMenuHarness("inspect @src/a please", "inspect @src/a".length);

		applyComposerMenuAction("menu-next", h.deps);
		expect(h.menuIdx).toBe(1); // "app.ts"

		applyComposerMenuAction("menu-complete", h.deps);
		expect(h.input.text).toBe("inspect @src/app.ts please");
		expect(h.input.cursor).toBe("inspect @src/app.ts".length);
	});
});
