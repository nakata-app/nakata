import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { feedbackButtons, feedbackKey, readFeedback, writeFeedback } from "./message-feedback.js";

function memoryStorage() {
	const items = new Map();
	return {
		getItem: (key) => items.get(key) ?? null,
		setItem: (key, value) => items.set(key, value),
		removeItem: (key) => items.delete(key),
		items,
	};
}

function fakeDocument() {
	return {
		createElement() {
			const attributes = new Map();
			const listeners = new Map();
			return {
				attributes,
				setAttribute: (key, value) => attributes.set(key, value),
				addEventListener: (key, listener) => listeners.set(key, listener),
				click: () => listeners.get("click")(),
			};
		},
	};
}

const scope = { cwd: "/project", sessionId: "real-session", index: 3, text: "Original answer" };

test("feedback persists only for the original workspace, session and message", () => {
	const storage = memoryStorage();
	expect(writeFeedback(storage, scope, "up")).toBe(true);
	expect(readFeedback(storage, scope)).toBe("up");
	for (const other of [
		{ ...scope, cwd: "/another" },
		{ ...scope, sessionId: "another-session" },
		{ ...scope, index: 4 },
		{ ...scope, text: "Replaced answer" },
	]) expect(readFeedback(storage, other)).toBeNull();
	expect([...storage.items.keys()][0]).not.toContain(scope.text);
	expect(feedbackKey({ ...scope, sessionId: null })).toBeNull();
	expect(writeFeedback(storage, { ...scope, sessionId: null }, "up")).toBe(false);
});

test("feedback buttons expose pressed state, switch choice, undo and restore after render", () => {
	const storage = memoryStorage();
	const doc = fakeDocument();
	const failures = [];
	const [up, down] = feedbackButtons(doc, storage, scope, () => failures.push("failed"));
	expect(up.attributes.get("aria-label")).toBe("Helpful");
	expect(down.attributes.get("aria-label")).toBe("Not helpful");
	expect(up.attributes.get("aria-pressed")).toBe("false");
	up.click();
	expect(readFeedback(storage, scope)).toBe("up");
	expect(up.attributes.get("aria-pressed")).toBe("true");
	down.click();
	expect(readFeedback(storage, scope)).toBe("down");
	expect(up.attributes.get("aria-pressed")).toBe("false");
	expect(down.attributes.get("aria-pressed")).toBe("true");
	const restored = feedbackButtons(doc, storage, scope, () => failures.push("failed"));
	expect(restored[1].attributes.get("aria-pressed")).toBe("true");
	restored[1].click();
	expect(readFeedback(storage, scope)).toBeNull();
	expect(storage.items.size).toBe(0);
	expect(failures).toEqual([]);
});

test("storage failure leaves the visible choice unchanged and reports failure", () => {
	const storage = { getItem: () => null, setItem: () => { throw Error("full"); }, removeItem: () => { throw Error("full"); } };
	let failures = 0;
	const [up] = feedbackButtons(fakeDocument(), storage, scope, () => failures++);
	up.click();
	expect(up.attributes.get("aria-pressed")).toBe("false");
	expect(failures).toBe(1);
});

test("only Signature adds feedback to existing assistant copy and retry actions", () => {
	const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
	const css = readFileSync(new URL("./focus-studio.css", import.meta.url), "utf8");
	const actions = app.slice(app.indexOf("function messageActions(index)"), app.indexOf("const conversationEl ="));
	expect(actions).toContain('actionButton("copy", "Copy"');
	expect(actions).toContain('actionButton("retry", "Try again"');
	expect(actions).toContain('classList.contains("ui-signature")');
	expect(actions).toContain("feedbackButtons(document, storage");
	expect(app).toContain('message.role === "assistant"');
	expect(css).toContain("html.minimal.ui-signature .msg-feedback:focus-visible");
	expect(css).not.toMatch(/(?:^|\n)html\.minimal \.msg-feedback/m);
});
