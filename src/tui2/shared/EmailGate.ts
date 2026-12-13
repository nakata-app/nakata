// First-run email gate.
//
// Free coding needs no account, so without this we have no way to reach the
// people who install: no release notes, and no reminder before the free year
// runs out (which is the only moment a free user has a reason to pay).
//
// Deliberate design limits, each one costing us list size on purpose:
//   • the NETWORK is never a gate. If the vendor endpoint is unreachable the
//     address is kept locally and retried on a later run, and the product opens
//     anyway. A mailing list must never be able to lock someone out of the tool
//     they installed.
//   • headless runs (nakata -p, pipes, CI) never see this. Prompting there
//     would break every script that shells out to nakata.
//   • no verification link. Round-tripping to an inbox to try a CLI loses more
//     real users than the fake addresses it filters, and undelivered addresses
//     fall out by themselves on the first send.

import { isPlausibleEmail } from "../../license/register.ts";
import type { ParsedKey } from "../../termio/parse-keypress.ts";
import {
	ANSI,
	type PromptStep,
	printableText,
	runNativePrompt,
	style,
} from "./native-prompt.ts";

export interface EmailGateState {
	value: string;
	error: string | null;
}

export function createEmailGateState(): EmailGateState {
	return { value: "", error: null };
}

export function stepEmailGate(
	state: EmailGateState,
	key: ParsedKey,
): PromptStep<EmailGateState, string> {
	if (key.name === "return" || key.name === "enter") {
		const addr = state.value.trim();
		if (!isPlausibleEmail(addr)) {
			return {
				kind: "continue",
				state: {
					...state,
					error:
						addr.length === 0
							? "An email is required to continue."
							: `That does not look like an email: ${addr}`,
				},
			};
		}
		return { kind: "done", result: addr };
	}
	if (key.name === "backspace" || key.name === "delete") {
		return {
			kind: "continue",
			state: { value: state.value.slice(0, -1), error: null },
		};
	}
	// Ignore control keys; accept ordinary printable input without whitespace.
	if (key.ctrl || key.meta || key.name === "escape" || key.name === "tab") {
		return { kind: "continue", state };
	}
	const text = printableText(key).replace(/[\r\n]/g, "");
	if (text.length > 0 && !text.includes(" ")) {
		return {
			kind: "continue",
			state: {
				value: (state.value + text).slice(0, 200),
				error: null,
			},
		};
	}
	return { kind: "continue", state };
}

export function renderEmailGate(state: EmailGateState): string[] {
	const lines: string[] = [
		"",
		` ${style("Nakata", ANSI.bold, ANSI.cyan)}`,
		"",
		" Leave an email address:",
		` ${style(" · a note when a new version ships", ANSI.gray)}`,
		` ${style(" · one reminder before your free year runs out", ANSI.gray)}`,
		"",
		` Email: ${style(state.value, ANSI.cyan)}${style("▏", ANSI.cyan)}`,
	];
	if (state.error) {
		lines.push("", ` ${style(state.error, ANSI.red)}`);
	}
	lines.push(
		"",
		` ${style("Not used for anything else. Enter to continue.", ANSI.gray)}`,
		"",
	);
	return lines;
}

/** Renders the gate and resolves with the address the user typed. */
export async function showEmailGate(): Promise<string> {
	return await runNativePrompt<EmailGateState, string>({
		initialState: createEmailGateState(),
		render: (state) => renderEmailGate(state),
		onKey: stepEmailGate,
	});
}
