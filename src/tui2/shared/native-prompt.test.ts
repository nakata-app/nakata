import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { INITIAL_STATE, type ParsedKey, parseMultipleKeypresses } from "../../termio/parse-keypress.ts";
import { stringWidth } from "../../termio/stringWidth.ts";
import {
	createApiKeyWizardState,
	renderApiKeyWizard,
	stepApiKeyWizard,
} from "./ApiKeyWizard.ts";
import {
	createEmailGateState,
	renderEmailGate,
	stepEmailGate,
} from "./EmailGate.ts";
import {
	ANSI,
	drawBox,
	type PromptStdin,
	type PromptStdout,
	runNativePrompt,
} from "./native-prompt.ts";
import {
	createStartupPickerState,
	renderStartupPicker,
	stepStartupPicker,
} from "./StartupPicker.ts";
import { renderWirePickerPrompt, stepWirePicker } from "./WirePicker.ts";

function parseKey(raw: string): ParsedKey {
	const [inputs, nextState] = parseMultipleKeypresses(INITIAL_STATE, raw);
	const all =
		inputs.length > 0 || nextState.incomplete.length === 0
			? inputs
			: parseMultipleKeypresses(nextState, null)[0];
	const first = all.find((i): i is ParsedKey => i.kind === "key");
	if (!first) throw new Error(`Expected ParsedKey for ${JSON.stringify(raw)}`);
	return first;
}

function makeFakeIo(columns = 80) {
	const rawCalls: boolean[] = [];
	const stdin = Object.assign(new EventEmitter(), {
		isTTY: true,
		isRaw: false,
		setRawMode(mode: boolean) {
			rawCalls.push(mode);
			this.isRaw = mode;
		},
		resume() {},
		pause() {},
	}) as PromptStdin;
	const chunks: string[] = [];
	const stdout = Object.assign(new EventEmitter(), {
		isTTY: true,
		columns,
		write(chunk: string) {
			chunks.push(chunk);
			return true;
		},
	}) as PromptStdout;
	return { stdin, stdout, rawCalls, chunks };
}

describe("native-prompt runner", () => {
	test("toggles raw mode, handles bracketed paste, and restores terminal cleanly", async () => {
		const { stdin, stdout, rawCalls, chunks } = makeFakeIo(80);
		const promise = runNativePrompt({
			initialState: createEmailGateState(),
			render: renderEmailGate,
			onKey: stepEmailGate,
			stdin,
			stdout,
		});
		// Bracketed paste of a valid email followed by Enter
		stdin.emit("data", "\x1b[200~user@example.com\x1b[201~\r");
		const result = await promise;
		expect(result).toBe("user@example.com");
		expect(rawCalls).toEqual([true, false]);
		expect(chunks.join("")).toContain("\x1b[?25l");
		expect(chunks.join("")).toContain("\x1b[?25h");
		expect(stdin.listenerCount("data")).toBe(0);
		expect(stdin.listenerCount("error")).toBe(0);
	});

	test("transient TTY EIO error on stdin never throws uncaughtException", async () => {
		const { stdin, stdout } = makeFakeIo(80);
		const promise = runNativePrompt({
			initialState: { cursorIndex: 0 },
			render: renderWirePickerPrompt,
			onKey: stepWirePicker,
			onErrorResult: () => null,
			stdin,
			stdout,
		});
		expect(() =>
			stdin.emit("error", Object.assign(new Error("EIO"), { code: "EIO" })),
		).not.toThrow();
		expect(await promise).toBeNull();
	});

	test("bare Escape flushes incomplete sequence and cancels prompt cleanly", async () => {
		const { stdin, stdout } = makeFakeIo(80);
		const promise = runNativePrompt({
			initialState: { cursorIndex: 0 },
			render: renderWirePickerPrompt,
			onKey: stepWirePicker,
			onErrorResult: () => null,
			stdin,
			stdout,
		});
		stdin.emit("data", "\x1b");
		expect(await promise).toBeNull();
	});

	test("drawBox clips long rows to terminal width so boxes never wrap", () => {
		const lines = drawBox(["a".repeat(120)], {
			borderStyle: "round",
			borderColor: ANSI.cyan,
			paddingX: 2,
			paddingY: 1,
			maxWidth: 40,
		});
		for (const line of lines) {
			expect(stringWidth(line)).toBeLessThanOrEqual(40);
		}
	});
});

describe("EmailGate (native ANSI)", () => {
	test("validates empty and malformed emails, supports backspace, and submits valid address", () => {
		let s = createEmailGateState();
		let step = stepEmailGate(s, parseKey("\r"));
		expect(step.kind).toBe("continue");
		if (step.kind === "continue") {
			s = step.state;
			expect(s.error).toContain("required");
		}
		for (const ch of "bad email") {
			step = stepEmailGate(s, parseKey(ch));
			if (step.kind === "continue") s = step.state;
		}
		// Space must be ignored
		expect(s.value).toBe("bademail");
		step = stepEmailGate(s, parseKey("\r"));
		expect(step.kind).toBe("continue");
		if (step.kind === "continue") {
			s = step.state;
			expect(s.error).toContain("does not look like an email");
		}
		for (let i = 0; i < 8; i++) {
			step = stepEmailGate(s, parseKey("\x7f"));
			if (step.kind === "continue") s = step.state;
		}
		expect(s.value).toBe("");
		for (const ch of "a@b.dev") {
			step = stepEmailGate(s, parseKey(ch));
			if (step.kind === "continue") s = step.state;
		}
		expect(renderEmailGate(s).join("\n")).toContain("a@b.dev");
		step = stepEmailGate(s, parseKey("\r"));
		expect(step).toEqual({ kind: "done", result: "a@b.dev" });
	});
});

describe("WirePicker (native ANSI)", () => {
	test("navigates with arrows/j/k, selects by digit or Enter, cancels on Esc/Ctrl+C", () => {
		let s = { cursorIndex: 0 };
		const r = stepWirePicker(s, parseKey("\x1b[B")); // down -> 1 (listen)
		expect(r.kind).toBe("continue");
		if (r.kind === "continue") s = r.state;
		expect(s.cursorIndex).toBe(1);
		expect(stepWirePicker(s, parseKey("\r"))).toEqual({ kind: "done", result: "listen" });
		expect(stepWirePicker(s, parseKey("3"))).toEqual({ kind: "done", result: "discover" });
		expect(stepWirePicker(s, parseKey("\x1b"))).toEqual({ kind: "done", result: null });
		expect(stepWirePicker(s, parseKey("\x03"))).toEqual({ kind: "done", result: null });
		expect(renderWirePickerPrompt(s, 80).join("\n")).toContain("Wire · ne yapmak istersin?");
	});
});

describe("ApiKeyWizard (native ANSI)", () => {
	test("selects provider, masks key, saves via callback, and supports Ollama & Skip", () => {
		const saved: Array<{ provider: string; key: string }> = [];
		const save = (provider: string, key: string) => saved.push({ provider, key });

		// Ollama direct local path (option 5)
		const ollamaStep = stepApiKeyWizard(createApiKeyWizardState(), parseKey("5"), save);
		expect(ollamaStep).toEqual({ kind: "done", result: { provider: "ollama" } });

		// Skip path (option 6)
		const skipStep = stepApiKeyWizard(createApiKeyWizardState(), parseKey("6"), save);
		expect(skipStep).toEqual({ kind: "done", result: null });

		// Key entry + validation + Esc back + submit
		let s = createApiKeyWizardState();
		let step = stepApiKeyWizard(s, parseKey("2"), save); // DeepSeek
		expect(step.kind).toBe("continue");
		if (step.kind === "continue") s = step.state;
		expect(s.step).toBe("input_key");

		// Empty enter -> error
		step = stepApiKeyWizard(s, parseKey("\r"), save);
		if (step.kind === "continue") s = step.state;
		expect(s.error).toBe("API key cannot be empty.");

		// Paste key and verify masked render
		step = stepApiKeyWizard(s, parseKey("\x1b[200~sk-1234567890\x1b[201~"), save);
		if (step.kind === "continue") s = step.state;
		expect(renderApiKeyWizard(s, 100).join("\n")).toContain("sk-1•••••••••");

		step = stepApiKeyWizard(s, parseKey("\r"), save);
		expect(step).toEqual({
			kind: "done",
			result: { provider: "deepseek", key: "sk-1234567890" },
		});
		expect(saved).toEqual([{ provider: "deepseek", key: "sk-1234567890" }]);
	});
});

describe("StartupPicker (native ANSI)", () => {
	test("completes 2-axis and 3-axis taste flows with digits and Enter", () => {
		// 2-axis flow: digit 2 (lean) -> digit 2 (plan)
		let s = createStartupPickerState(false);
		let step = stepStartupPicker(s, parseKey("2"));
		expect(step.kind).toBe("continue");
		if (step.kind === "continue") s = step.state;
		step = stepStartupPicker(s, parseKey("2"));
		expect(step).toEqual({
			kind: "done",
			result: { surface: "lean", permissionMode: "plan" },
		});

		// 3-axis taste flow: Enter (full) -> Enter (autoMode) -> digit 2 (Not now)
		let s3 = createStartupPickerState(true);
		expect(renderStartupPicker(s3, 100).join("\n")).toContain(
			"Learn coding taste from prior sessions?",
		);
		step = stepStartupPicker(s3, parseKey("\r"));
		if (step.kind === "continue") s3 = step.state;
		step = stepStartupPicker(s3, parseKey("\r"));
		if (step.kind === "continue") s3 = step.state;
		step = stepStartupPicker(s3, parseKey("2"));
		expect(step).toEqual({
			kind: "done",
			result: {
				surface: "full",
				permissionMode: "autoMode",
				learnFromHistory: false,
			},
		});
	});
});
