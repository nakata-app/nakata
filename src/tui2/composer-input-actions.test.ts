import { describe, expect, test } from "bun:test";
import { createComposerInputController } from "./composer-input-actions.ts";
import type { InputState } from "./input-state.ts";
import { MAX_INPUT_CHARS } from "./limits.ts";
import type { FleetGroupView } from "./view.ts";

function makeInput(text = "", cursor = text.length, history: string[] = []): InputState {
	return { text, cursor, history, historyIndex: history.length };
}

describe("createComposerInputController", () => {
	test("insert and paste replace active selections, route wizard pastes, and enforce MAX_INPUT_CHARS once", () => {
		const input = makeInput("hello world", 11);
		const systemNotes: string[] = [];
		const wizardPastes: string[] = [];
		let wizardOpen = false;
		const ctl = createComposerInputController({
			input,
			attachDroppedPaths: (t) => t,
			isImageWizardOpen: () => wizardOpen,
			appendWizardPaste: (t) => { wizardPastes.push(t); },
			getFleetGroups: () => [],
			getFleetFocus: () => null,
			setFleetFocus: () => {},
			setTranscriptScroll: () => {},
			isBusy: () => false,
			isPttBusy: () => false,
			pttCancelRecording: () => {},
			abortTurn: () => {},
			turnState: {
				apply: (ev) => {
					if (ev.type === "system") systemNotes.push(ev.content);
					return 0;
				},
				dismissLastCommandOutput: () => 0,
			},
			requestRender: () => {},
		});

		ctl.setSelAnchor(6);
		ctl.insert("nakata");
		expect(input.text).toBe("hello nakata");
		expect(input.cursor).toBe(12);
		expect(ctl.getSelAnchor()).toBeNull();

		wizardOpen = true;
		ctl.paste("prompt text");
		expect(wizardPastes).toEqual(["prompt text"]);
		expect(input.text).toBe("hello nakata");
		wizardOpen = false;

		ctl.paste("x".repeat(MAX_INPUT_CHARS));
		ctl.paste("y".repeat(MAX_INPUT_CHARS));
		expect(systemNotes.length).toBe(1);
		expect(systemNotes[0]).toContain("Paste rejected");
	});

	test("moveCursor cycles fleet focus on empty composer when workers are active", () => {
		const input = makeInput("", 0);
		let focus: number | null = null as number | null;
		const groups: FleetGroupView[] = [
			{
				id: "fleet",
				label: "Fleet",
				source: "fleet",
				workers: [
					{ index: 0, workerType: "w0", task: "t0", phase: "running", activity: "", startedAt: 0 },
					{ index: 1, workerType: "w1", task: "t1", phase: "start", activity: "", startedAt: 0 },
				],
			},
		];
		const ctl = createComposerInputController({
			input,
			attachDroppedPaths: (t) => t,
			isImageWizardOpen: () => false,
			appendWizardPaste: () => {},
			getFleetGroups: () => groups,
			getFleetFocus: () => focus,
			setFleetFocus: (f) => { focus = f; },
			setTranscriptScroll: () => {},
			isBusy: () => false,
			isPttBusy: () => false,
			pttCancelRecording: () => {},
			abortTurn: () => {},
			turnState: { apply: () => 0, dismissLastCommandOutput: () => 0 },
			requestRender: () => {},
		});

		ctl.moveCursor("left");
		expect(focus).toBe(0);
		ctl.moveCursor("left");
		expect(focus).toBe(1);
		ctl.moveCursor("left");
		expect(focus).toBeNull();
		ctl.moveCursor("right");
		expect(focus).toBe(1);
	});

	test("escPress runs 1/2/3-tap state machine and cancels PTT immediately", () => {
		const input = makeInput("", 0);
		let clock = 1000;
		let busy = false;
		let pttBusy = true;
		let pttCancelled = 0;
		let dismissed = 0;
		let aborted = 0;

		const ctl = createComposerInputController({
			input,
			attachDroppedPaths: (t) => t,
			isImageWizardOpen: () => false,
			appendWizardPaste: () => {},
			getFleetGroups: () => [],
			getFleetFocus: () => null,
			setFleetFocus: () => {},
			setTranscriptScroll: () => {},
			isBusy: () => busy,
			isPttBusy: () => pttBusy,
			pttCancelRecording: () => { pttCancelled += 1; pttBusy = false; },
			abortTurn: () => { aborted += 1; },
			turnState: {
				apply: () => 0,
				dismissLastCommandOutput: () => { dismissed += 1; return 1; },
			},
			requestRender: () => {},
			now: () => clock,
		});

		// PTT active -> immediate cancel
		ctl.escPress();
		expect(pttCancelled).toBe(1);

		// Idle + empty -> 1st Esc dismisses command output
		clock += 100;
		ctl.escPress();
		expect(dismissed).toBe(1);

		// Draft present + idle -> 2 quick Esc presses clear draft
		clock += 600;
		input.text = "draft";
		input.cursor = 5;
		ctl.escPress();
		expect(input.text).toBe("draft");
		clock += 100;
		ctl.escPress();
		expect(input.text).toBe("");

		// Busy -> 3 quick Esc presses abort the running turn
		busy = true;
		clock += 600;
		ctl.escPress();
		clock += 100;
		ctl.escPress();
		expect(aborted).toBe(0);
		clock += 100;
		ctl.escPress();
		expect(aborted).toBe(1);
	});
});
