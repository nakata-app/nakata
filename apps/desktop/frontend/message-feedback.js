import { t } from "./i18n.js";
const FEEDBACK_PREFIX = "nakata.signature.feedback.v1";

export function feedbackKey({ cwd, sessionId, index, text }) {
	if (!cwd || !sessionId || !Number.isInteger(index) || index < 0 || typeof text !== "string") return null;
	let hash = 0xcbf29ce484222325n;
	for (let i = 0; i < text.length; i++) {
		hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
	}
	return `${FEEDBACK_PREFIX}:${JSON.stringify([cwd, sessionId, index, text.length, hash.toString(16)])}`;
}

export function readFeedback(storage, scope) {
	const key = feedbackKey(scope);
	if (!key) return null;
	try {
		const value = storage?.getItem(key);
		return value === "up" || value === "down" ? value : null;
	} catch {
		return null;
	}
}

export function writeFeedback(storage, scope, value) {
	const key = feedbackKey(scope);
	if (!key || (value !== null && value !== "up" && value !== "down")) return false;
	try {
		if (value === null) storage.removeItem(key);
		else storage.setItem(key, value);
		return storage.getItem(key) === value;
	} catch {
		return false;
	}
}

export function feedbackButtons(doc, storage, scope, onFailure, onChange) {
	let selected = readFeedback(storage, scope);
	const buttons = [
		["up", t("Helpful"), '<path d="M7 10v11H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3Zm0 0 4-8a2 2 0 0 1 3 2v5h5a3 3 0 0 1 3 3l-1 6a3 3 0 0 1-3 3H7"/>'],
		["down", t("Not helpful"), '<path d="M7 14V3H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3Zm0 0 4 8a2 2 0 0 0 3-2v-5h5a3 3 0 0 0 3-3l-1-6a3 3 0 0 0-3-3H7"/>'],
	].map(([value, label, icon]) => {
		const button = doc.createElement("button");
		button.type = "button";
		button.className = "msg-action msg-feedback";
		button.setAttribute("aria-label", label);
		button.title = `${label} · ${t("local feedback")}`;
		button.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>`;
		button.disabled = !feedbackKey(scope);
		if (button.disabled) button.title = t("Feedback is available after this session is saved");
		button.addEventListener("click", () => {
			const next = selected === value ? null : value;
			if (!writeFeedback(storage, scope, next)) {
				onFailure();
				return;
			}
			selected = next;
			update();
			onChange?.(next);
		});
		return button;
	});
	function update() {
		for (const [i, button] of buttons.entries()) {
			button.setAttribute("aria-pressed", String(selected === (i === 0 ? "up" : "down")));
		}
	}
	update();
	return buttons;
}
