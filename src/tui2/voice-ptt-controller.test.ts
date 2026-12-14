import { describe, expect, test } from "bun:test";
import { createVoicePttController } from "./voice-ptt-controller.ts";

describe("createVoicePttController", () => {
	test("blocks microphone recording over SSH with a helpful system error", () => {
		const applied: unknown[] = [];
		let renders = 0;
		const ctl = createVoicePttController({
			isVoiceInputEnabled: () => true,
			isBusy: () => false,
			isVimNormal: () => false,
			hasAnyOverlay: () => false,
			hasPendingWizard: () => false,
			getInput: () => ({ text: "", cursor: 0 }),
			getSelAnchor: () => null,
			clearSelectionAndPasteChips: () => {},
			turnState: {
				apply: (ev) => {
					applied.push(ev);
					return 0;
				},
			},
			requestRender: () => {
				renders += 1;
			},
			env: { SSH_TTY: "/dev/pts/0" },
		});

		ctl.start();
		expect(ctl.isActive()).toBe(false);
		expect(ctl.isBusy()).toBe(false);
		expect(renders).toBe(1);
		expect(applied[0]).toMatchObject({ type: "system", isError: true });
	});

	test("merges dictated text into composer and tracks active -> transcribing -> idle states", async () => {
		const input = { text: "hello ", cursor: 6 };
		let cleared = 0;
		let finishDictation!: (text: string) => void;

		const ctl = createVoicePttController({
			isVoiceInputEnabled: () => true,
			isBusy: () => false,
			isVimNormal: () => false,
			hasAnyOverlay: () => false,
			hasPendingWizard: () => false,
			getInput: () => input,
			getSelAnchor: () => null,
			clearSelectionAndPasteChips: () => {
				cleared += 1;
			},
			turnState: { apply: () => 0 },
			requestRender: () => {},
			env: {},
			loadConfig: (() => ({})) as never,
			dictate: () =>
				new Promise<string>((resolve) => {
					finishDictation = resolve;
				}),
		});

		ctl.start();
		expect(ctl.isActive()).toBe(true);
		expect(ctl.isBusy()).toBe(true);
		expect(ctl.isTranscribing()).toBe(false);

		ctl.end();
		expect(ctl.isActive()).toBe(false);
		expect(ctl.isTranscribing()).toBe(true);

		finishDictation("world");
		await Bun.sleep(10);
		expect(ctl.isBusy()).toBe(false);
		expect(input.text).toBe("hello world");
		expect(cleared).toBe(1);
	});

	test("cancelling recording aborts silently without emitting an error card", async () => {
		const applied: unknown[] = [];
		const ctl = createVoicePttController({
			isVoiceInputEnabled: () => true,
			isBusy: () => false,
			isVimNormal: () => false,
			hasAnyOverlay: () => false,
			hasPendingWizard: () => false,
			getInput: () => ({ text: "", cursor: 0 }),
			getSelAnchor: () => null,
			clearSelectionAndPasteChips: () => {},
			turnState: {
				apply: (ev) => {
					applied.push(ev);
					return 0;
				},
			},
			requestRender: () => {},
			env: {},
			loadConfig: (() => ({})) as never,
			dictate: (_cfg, cancelSignal) =>
				new Promise<string>((_resolve, reject) => {
					cancelSignal?.addEventListener("abort", () => {
						const err = new Error("aborted");
						err.name = "AbortError";
						reject(err);
					});
				}),
		});

		ctl.start();
		ctl.cancel();
		await Bun.sleep(10);
		expect(ctl.isBusy()).toBe(false);
		expect(applied).toHaveLength(0);
		ctl.dispose();
	});
});
