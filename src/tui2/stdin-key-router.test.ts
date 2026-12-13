import { describe, expect, test } from "bun:test";
import type { CoreAction } from "./keymap.ts";
import { createStdinKeyRouter } from "./stdin-key-router.ts";

describe("createStdinKeyRouter", () => {
	test("aborts immediately on a triple-Esc raw burst while busy", () => {
		let busy = true;
		let aborts = 0;
		let renders = 0;
		const actions: CoreAction[] = [];

		const router = createStdinKeyRouter({
			setInputFrame: () => {},
			isBusy: () => busy,
			abortTurn: () => {
				aborts += 1;
			},
			markActivity: () => {},
			handleMouse: () => {},
			handleVoiceKey: () => false,
			hasAnyOverlay: () => false,
			isInputEmpty: () => true,
			isVimEnabled: () => false,
			getVimMode: () => "insert",
			isPendingVideoActive: () => false,
			isMenuOpen: () => false,
			onAction: (a) => actions.push(a),
			requestRender: () => {
				renders += 1;
			},
			now: () => 1000,
			escapeFlushMs: 500,
		});
		try {
			router.onData(Buffer.from("\x1b"));
			router.onData(Buffer.from("\x1b"));
			router.onData(Buffer.from("\x1b"));
			expect(aborts).toBe(1);
			expect(renders).toBe(1);
			// The 3rd Esc short-circuits before parseMultipleKeypresses, so only the
			// 1st buffered Esc (flushed by the 2nd Esc) ever reached onAction.
			expect(actions).toEqual([{ type: "esc-press" }]);

			// Idle typing dispatches normal insert actions
			busy = false;
			router.onData(Buffer.from("a"));
			expect(actions.at(-1)).toEqual({ type: "insert", text: "a" });
		} finally {
			router.dispose();
		}
	});

	test("flushes incomplete escape sequences cleanly and passes pendingVideoActive consistently", () => {
		const actions: CoreAction[] = [];
		let activities = 0;

		const router = createStdinKeyRouter({
			setInputFrame: () => {},
			isBusy: () => false,
			abortTurn: () => {},
			markActivity: () => {
				activities += 1;
			},
			handleMouse: () => {},
			handleVoiceKey: () => false,
			hasAnyOverlay: () => false,
			isInputEmpty: () => true,
			isVimEnabled: () => false,
			getVimMode: () => "insert",
			isPendingVideoActive: () => true,
			isMenuOpen: () => false,
			onAction: (a) => actions.push(a),
			requestRender: () => {},
			escapeFlushMs: 500,
		});
		try {
			router.onData(Buffer.from("\x1b"));
			router.flushIncomplete();
			// With pendingVideoActive=true, Esc maps to interrupt (cancels video wizard)
			expect(actions).toEqual([{ type: "interrupt" }]);
			expect(activities).toBe(0);
		} finally {
			router.dispose();
		}
	});
});
