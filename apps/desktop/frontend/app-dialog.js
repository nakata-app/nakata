// In-app replacements for window.prompt / confirm / alert. The Tauri webview
// does not implement the native ones: they return null/false at once, so a
// "Rename" or "Close thread?" silently did nothing.

function openDialog({ message, value = null, okLabel = "OK", cancelLabel = "Cancel", danger = false, alertOnly = false }) {
	return new Promise((resolve) => {
		const backdrop = document.createElement("div");
		backdrop.className = "app-dialog-backdrop";
		const box = document.createElement("form");
		box.className = "app-dialog";
		box.setAttribute("role", "dialog");
		box.setAttribute("aria-modal", "true");
		const text = document.createElement("p");
		text.className = "app-dialog-text";
		text.textContent = message;
		box.append(text);
		let input = null;
		if (value !== null) {
			input = document.createElement("input");
			input.className = "app-dialog-input";
			input.value = value;
			input.spellcheck = false;
			box.append(input);
		}
		const actions = document.createElement("div");
		actions.className = "app-dialog-actions";
		const cancel = document.createElement("button");
		cancel.type = "button";
		cancel.textContent = cancelLabel;
		const ok = document.createElement("button");
		ok.type = "submit";
		ok.className = danger ? "danger" : "primary";
		ok.textContent = okLabel;
		if (!alertOnly) actions.append(cancel);
		actions.append(ok);
		box.append(actions);
		backdrop.append(box);
		const prevFocus = document.activeElement;
		const done = (result) => {
			document.removeEventListener("keydown", onKey, true);
			backdrop.remove();
			prevFocus?.focus?.();
			resolve(result);
		};
		const onKey = (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				done(value !== null ? null : false);
			}
		};
		document.addEventListener("keydown", onKey, true);
		cancel.addEventListener("click", () => done(value !== null ? null : false));
		backdrop.addEventListener("mousedown", (event) => {
			if (event.target === backdrop) done(value !== null ? null : false);
		});
		box.addEventListener("submit", (event) => {
			event.preventDefault();
			done(value !== null ? input.value : true);
		});
		document.body.append(backdrop);
		if (input) {
			input.focus();
			input.select();
		} else ok.focus();
	});
}

// Test drivers stub window.confirm/prompt/alert to answer dialogs; honour a
// stub (a non-native function) so scripted runs keep working.
const stubbed = (fn) => typeof fn === "function" && !/\[native code\]/.test(Function.prototype.toString.call(fn));

/** Resolves to the entered text, or null if cancelled. */
export const appPrompt = (message, value = "", okLabel = "Save") =>
	stubbed(window.prompt) ? Promise.resolve(window.prompt(message, value)) : openDialog({ message, value: String(value ?? ""), okLabel });
/** Resolves to true/false. */
export const appConfirm = (message, { okLabel = "OK", danger = false } = {}) =>
	stubbed(window.confirm) ? Promise.resolve(Boolean(window.confirm(message))) : openDialog({ message, okLabel, danger });
/** Shows a message with one button. */
export const appAlert = (message) => (stubbed(window.alert) ? Promise.resolve(window.alert(message)) : openDialog({ message, alertOnly: true }));
