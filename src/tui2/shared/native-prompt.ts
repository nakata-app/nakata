// Native ANSI interactive prompt runner for pre-TUI setup/onboarding wizards
// (StartupPicker, ApiKeyWizard, WirePicker). Replaces the last Ink prompt surfaces
// React/Ink render() call sites using our own termio keypress parser, string
// width, and sliceAnsi primitives — zero React, zero Yoga, zero Ink.

import type { EventEmitter } from "node:events";
import { DBP, EBP, HIDE_CURSOR, SHOW_CURSOR } from "../../termio/dec.ts";
import {
	INITIAL_STATE,
	type ParsedKey,
	parseMultipleKeypresses,
} from "../../termio/parse-keypress.ts";
import { stringWidth } from "../../termio/stringWidth.ts";
import sliceAnsi from "../../utils/sliceAnsi.ts";

export const ANSI = {
	reset: "\x1b[0m",
	bold: "\x1b[1m",
	cyan: "\x1b[36m",
	green: "\x1b[32m",
	red: "\x1b[31m",
	gray: "\x1b[90m",
	white: "\x1b[37m",
	yellowBright: "\x1b[93m",
	blueBright: "\x1b[94m",
	blackBright: "\x1b[90m",
} as const;

export function fgRgb(r: number, g: number, b: number): string {
	return `\x1b[38;2;${r};${g};${b}m`;
}

export function style(text: string, ...codes: string[]): string {
	if (codes.length === 0) return text;
	return `${codes.join("")}${text}${ANSI.reset}`;
}

export interface BoxOptions {
	borderStyle: "single" | "round";
	borderColor: string;
	paddingX?: number;
	paddingY?: number;
	maxWidth?: number;
}

const BORDERS = {
	single: { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│" },
	round: { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" },
} as const;

/** Render a bordered ANSI box clipped cleanly to terminal columns (no wrap). */
export function drawBox(contentLines: string[], opts: BoxOptions): string[] {
	const b = BORDERS[opts.borderStyle];
	const padX = opts.paddingX ?? 1;
	const padY = opts.paddingY ?? 1;
	const maxCols = Math.max(20, opts.maxWidth ?? 100);
	const maxInner = Math.max(4, maxCols - 2 - padX * 2);

	const clipped = contentLines.map((line) =>
		stringWidth(line) > maxInner ? sliceAnsi(line, 0, maxInner) : line,
	);
	const innerWidth = Math.min(
		maxInner,
		Math.max(1, ...clipped.map((l) => stringWidth(l))),
	);
	const totalInner = innerWidth + padX * 2;
	const hBar = b.h.repeat(totalInner);
	const c = opts.borderColor;
	const pad = " ".repeat(padX);

	const out: string[] = [];
	out.push(`${c}${b.tl}${hBar}${b.tr}${ANSI.reset}`);
	for (let i = 0; i < padY; i++) {
		out.push(`${c}${b.v}${ANSI.reset}${" ".repeat(totalInner)}${c}${b.v}${ANSI.reset}`);
	}
	for (const line of clipped) {
		const w = stringWidth(line);
		const trail = " ".repeat(Math.max(0, innerWidth - w));
		out.push(
			`${c}${b.v}${ANSI.reset}${pad}${line}${ANSI.reset}${trail}${pad}${c}${b.v}${ANSI.reset}`,
		);
	}
	for (let i = 0; i < padY; i++) {
		out.push(`${c}${b.v}${ANSI.reset}${" ".repeat(totalInner)}${c}${b.v}${ANSI.reset}`);
	}
	out.push(`${c}${b.bl}${hBar}${b.br}${ANSI.reset}`);
	return out;
}

/** Extract ordinary printable text (or pasted text) from a ParsedKey. */
export function printableText(key: ParsedKey): string {
	if (key.isPasted) return key.sequence ?? "";
	if (key.ctrl || key.meta || key.option || key.super || key.fn) return "";
	const seq = key.sequence ?? "";
	if (seq.length === 0 || seq.startsWith("\x1b")) return "";
	// Filter C0 control characters and DEL (0x7f)
	let out = "";
	for (const ch of seq) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp >= 0x20 && cp !== 0x7f) out += ch;
	}
	return out;
}

export type PromptStep<S, R> =
	| { kind: "continue"; state: S }
	| { kind: "done"; result: R };

export interface PromptStdin extends EventEmitter {
	isTTY?: boolean;
	isRaw?: boolean;
	setRawMode?: (mode: boolean) => void;
	resume?: () => void;
	pause?: () => void;
}

export interface PromptStdout extends EventEmitter {
	isTTY?: boolean;
	columns?: number;
	write: (chunk: string) => boolean;
}

export interface RunNativePromptOptions<S, R> {
	initialState: S;
	render: (state: S, columns: number) => string[];
	onKey: (state: S, key: ParsedKey) => PromptStep<S, R>;
	onErrorResult?: () => R;
	stdin?: PromptStdin;
	stdout?: PromptStdout;
}

function visualRowCount(lines: string[], columns: number): number {
	const cols = Math.max(1, columns);
	let rows = 0;
	for (const line of lines) {
		const w = stringWidth(line);
		rows += Math.max(1, Math.ceil(w / cols));
	}
	return rows;
}

/**
 * Run an interactive ANSI prompt on raw-mode stdin, re-rendering in-place on
 * every keystroke and clearing the rendered block on finish.
 */
export async function runNativePrompt<S, R>(
	opts: RunNativePromptOptions<S, R>,
): Promise<R> {
	const stdin: PromptStdin = opts.stdin ?? (process.stdin as unknown as PromptStdin);
	const stdout: PromptStdout = opts.stdout ?? (process.stdout as unknown as PromptStdout);

	return await new Promise<R>((resolve) => {
		let state = opts.initialState;
		let keyState = INITIAL_STATE;
		let renderedRows = 0;
		let finished = false;
		let escFlushTimer: ReturnType<typeof setTimeout> | null = null;
		const wasRaw = Boolean(stdin.isRaw);
		const isTtyOut = Boolean(stdout.isTTY);

		const clearEscTimer = () => {
			if (escFlushTimer !== null) {
				clearTimeout(escFlushTimer);
				escFlushTimer = null;
			}
		};

		const clearRendered = () => {
			if (renderedRows > 0) {
				if (renderedRows > 1) {
					stdout.write(`\x1b[${renderedRows - 1}A`);
				}
				stdout.write("\r\x1b[J");
				renderedRows = 0;
			}
		};

		const paint = () => {
			const cols = Math.max(20, stdout.columns ?? 80);
			const lines = opts.render(state, cols);
			clearRendered();
			if (lines.length > 0) {
				stdout.write(lines.join("\n"));
				renderedRows = visualRowCount(lines, cols);
			}
		};

		const cleanup = () => {
			clearEscTimer();
			stdin.off("data", onData);
			stdin.off("error", onError);
			stdout.off("resize", onResize);
			clearRendered();
			if (isTtyOut) {
				stdout.write(`${DBP}${SHOW_CURSOR}`);
			}
			if (stdin.isTTY && typeof stdin.setRawMode === "function") {
				try {
					stdin.setRawMode(wasRaw);
				} catch {
					/* ignore tty restore failure on closed fd */
				}
			}
			stdin.pause?.();
		};

		const finish = (result: R) => {
			if (finished) return;
			finished = true;
			cleanup();
			resolve(result);
		};

		const onResize = () => {
			if (!finished) paint();
		};

		// Guard against transient TTY EIO (laptop wake, SSH blip, tmux reattach):
		// Node throws uncaughtException if a readable/data stream emits 'error'
		// without a listener.
		const onError = () => {
			if (opts.onErrorResult) {
				finish(opts.onErrorResult());
			}
		};

		const dispatchInputs = (inputs: ReturnType<typeof parseMultipleKeypresses>[0]) => {
			let dirty = false;
			for (const input of inputs) {
				if (input.kind !== "key") continue;
				if (input.eventType === "release") continue;
				const step = opts.onKey(state, input);
				if (step.kind === "done") {
					finish(step.result);
					return;
				}
				if (step.state !== state) {
					state = step.state;
					dirty = true;
				}
			}
			if (dirty && !finished) paint();
		};

		const onData = (chunk: Buffer | string) => {
			if (finished) return;
			clearEscTimer();
			const [inputs, nextKeyState] = parseMultipleKeypresses(keyState, chunk);
			keyState = nextKeyState;
			dispatchInputs(inputs);
			// A bare Escape byte sits in keyState.incomplete waiting for a CSI tail;
			// flush it after 30ms if no follow-up bytes arrive so Esc exits promptly.
			if (!finished && keyState.incomplete.length > 0 && keyState.mode === "NORMAL") {
				escFlushTimer = setTimeout(() => {
					escFlushTimer = null;
					if (finished) return;
					const [flushed, afterFlush] = parseMultipleKeypresses(keyState, null);
					keyState = afterFlush;
					dispatchInputs(flushed);
				}, 30);
			}
		};

		if (stdin.isTTY && typeof stdin.setRawMode === "function") {
			try {
				stdin.setRawMode(true);
			} catch {
				/* proceed even if raw mode unsupported */
			}
		}
		if (isTtyOut) {
			stdout.write(`${HIDE_CURSOR}${EBP}`);
		}
		stdin.on("error", onError);
		stdin.on("data", onData);
		stdout.on("resize", onResize);
		stdin.resume?.();
		paint();
	});
}
