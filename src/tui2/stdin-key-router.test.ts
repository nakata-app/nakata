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

	test("flushes incomplete escape sequences cleanly", () => {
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
			hasAnyOverlay: () => true,
			isInputEmpty: () => true,
			isVimEnabled: () => false,
			getVimMode: () => "insert",
			isMenuOpen: () => false,
			onAction: (a) => actions.push(a),
			requestRender: () => {},
			escapeFlushMs: 500,
		});
		try {
			router.onData(Buffer.from("\x1b"));
			router.flushIncomplete();
			expect(actions).toEqual([{ type: "interrupt" }]);
			expect(activities).toBe(0);
		} finally {
			router.dispose();
		}
	});
});

describe("createStdinKeyRouter UTF-8 chunk boundary", () => {
	test("a multi-byte character split across two reads produces one insert, not bogus meta chords", () => {
		const actions: CoreAction[] = [];
		const router = createStdinKeyRouter({
			setInputFrame: () => {},
			isBusy: () => false,
			abortTurn: () => {},
			markActivity: () => {},
			handleMouse: () => {},
			handleVoiceKey: () => false,
			hasAnyOverlay: () => false,
			isInputEmpty: () => true,
			isVimEnabled: () => false,
			getVimMode: () => "insert",
			isMenuOpen: () => false,
			onAction: (a) => actions.push(a),
			requestRender: () => {},
			now: () => 1000,
			escapeFlushMs: 500,
		});
		try {
			const bytes = Buffer.from("ğ", "utf8");
			router.onData(bytes.subarray(0, 1));
			router.onData(bytes.subarray(1));
			expect(actions).toEqual([{ type: "insert", text: "ğ" }]);
		} finally {
			router.dispose();
		}
	});
});

describe("createStdinKeyRouter UTF-8 tail across an ESC flush", () => {
	test("an escape-timeout flush does not discard a pending partial UTF-8 tail", () => {
		const actions: CoreAction[] = [];
		const router = createStdinKeyRouter({
			setInputFrame: () => {},
			isBusy: () => false,
			abortTurn: () => {},
			markActivity: () => {},
			handleMouse: () => {},
			handleVoiceKey: () => false,
			hasAnyOverlay: () => false,
			isInputEmpty: () => true,
			isVimEnabled: () => false,
			getVimMode: () => "insert",
			isMenuOpen: () => false,
			onAction: (a) => actions.push(a),
			requestRender: () => {},
			now: () => 1000,
			escapeFlushMs: 500,
		});
		try {
			const bytes = Buffer.from("ğ", "utf8");
			router.onData(bytes.subarray(0, 1));
			router.flushIncomplete();
			expect(actions.filter((a) => a.type === "insert")).toEqual([]);
			router.onData(bytes.subarray(1));
			expect(actions).toEqual([{ type: "insert", text: "ğ" }]);
		} finally {
			router.dispose();
		}
	});
});
