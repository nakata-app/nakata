// Theme, mouse-mode (+ Image Studio temporary elevation), and rotating
// composer tips controller extracted from src/tui2/entry.ts. Fixes tip-rotation
// startup order (started explicitly after requestRender exists, unref'd, and
// safely disposed on cleanup).

import { persistTuiMouseMode } from "../config/settings.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { type MouseMode, mouseTransitionSequence } from "./mouse-mode.ts";
import type { getTheme } from "./shared/theme.ts";

export const COMPOSER_TIPS: readonly string[] = [
	"Ctrl+P fold thinking · Ctrl+O expand tool output",
	"Type @ to reference a file or symbol in your prompt",
	"shift+tab cycles permission: accept → plan → deny",
	"/model <name> switches provider/model mid-session",
	"BYOK: /key <provider> <key>, then set SVELKA_PROVIDER=<provider> to run direct",
	"/goal <condition> keeps Nakata working until the condition is met",
	"/session list/resume to pick up where you left off",
	"/effort low|medium|high|xhigh|max|ultracode controls reasoning depth",
	"/cost shows running session cost vs a flagship-model baseline",
	"/stats shows token usage, turns, API duration, code changes",
	"End a line with \\ to add a newline instead of sending",
	"esc interrupts the current turn; goal stays set",
	"/task opens a structured card to capture a feature request",
	"/btw <question> asks a quick side question without interrupting the main work",
	"/clear resets the conversation but keeps session cost tracking",
	": vim mode: use h/j/k/l and w/b to navigate the composer",
	"/thinking toggles collapsed reasoning blocks on/off",
	"Drag an image onto the terminal to attach it as context",
];

export interface ThemeResolver {
	loadThemeName: () => string;
	getTheme: (name: string | undefined) => ReturnType<typeof getTheme>;
	saveThemeName: (name: string) => boolean;
	themeNames: () => string[];
}

export interface TuiPreferencesDeps {
	themeResolver: ThemeResolver;
	initialMouseMode: MouseMode;
	isImageWizardOpen: () => boolean;
	getCwd: () => string;
	turnState: Pick<TurnState, "apply">;
	requestRender: () => void;
	writeStdout?: (seq: string) => void;
	persistMouseMode?: (mode: MouseMode, cwd: string) => void;
	random?: () => number;
	tipIntervalMs?: number;
}

export interface TuiPreferencesController {
	getTheme: () => ReturnType<typeof getTheme>;
	getThemeName: () => string;
	applyTheme: (name: string) => void;
	getMouseMode: () => MouseMode;
	applyMouseMode: (mode: MouseMode) => void;
	wizardMouseEnter: () => void;
	wizardMouseExit: () => void;
	getWelcomeTip: () => string;
	getRotatingTip: () => string;
	startTipRotation: () => void;
	dispose: () => void;
}

export function createTuiPreferencesController(
	deps: TuiPreferencesDeps,
): TuiPreferencesController {
	const writeStdout = deps.writeStdout ?? ((seq: string) => {
		process.stdout.write(seq);
	});
	const persistMouseMode = deps.persistMouseMode ?? persistTuiMouseMode;
	const random = deps.random ?? Math.random;
	const tipIntervalMs = deps.tipIntervalMs ?? 45_000;

	let loadedThemeName = deps.themeResolver.loadThemeName();
	let theme = deps.themeResolver.getTheme(loadedThemeName);
	let mouseMode: MouseMode = deps.initialMouseMode;
	let wizardPrevMouse: MouseMode | null = null;

	const pickTip = (): string =>
		COMPOSER_TIPS[Math.floor(random() * COMPOSER_TIPS.length) % COMPOSER_TIPS.length]!;
	const welcomeTip = pickTip();
	let rotatingTip = welcomeTip;
	let rotateTipTimer: ReturnType<typeof setInterval> | null = null;

	const wizardMouseEnter = (): void => {
		if (mouseMode === "off") {
			wizardPrevMouse = "off";
			mouseMode = "select";
			const seq = mouseTransitionSequence("off", "select");
			if (seq) writeStdout(seq);
		}
	};

	const wizardMouseExit = (): void => {
		if (wizardPrevMouse !== null) {
			const seq = mouseTransitionSequence(mouseMode, wizardPrevMouse);
			mouseMode = wizardPrevMouse;
			wizardPrevMouse = null;
			if (seq) writeStdout(seq);
		}
	};

	const applyTheme = (name: string): void => {
		if (!deps.themeResolver.themeNames().includes(name)) {
			deps.turnState.apply({
				type: "system",
				content: `Unknown theme "${name}". Available: ${deps.themeResolver.themeNames().join(", ")}.`,
				isError: true,
			});
			deps.requestRender();
			return;
		}
		if (!deps.themeResolver.saveThemeName(name)) {
			deps.turnState.apply({
				type: "system",
				content: `Failed to save theme "${name}".`,
				isError: true,
			});
			deps.requestRender();
			return;
		}
		theme = deps.themeResolver.getTheme(name);
		loadedThemeName = name;
		deps.turnState.apply({ type: "system", content: `Theme set to ${name}.`, isError: false });
		deps.requestRender();
	};

	const applyMouseMode = (mode: MouseMode): void => {
		// An explicit /mouse pick wins over the wizard's temporary elevation.
		if (deps.isImageWizardOpen()) wizardPrevMouse = null;
		const transition = mouseTransitionSequence(mouseMode, mode);
		mouseMode = mode;
		persistMouseMode(mode, deps.getCwd());
		if (transition) writeStdout(transition);
		const note =
			mode === "select"
				? "Mouse mode set to select. Nakata draws its own selection band on drag (no auto-copy); Shift+drag for native terminal copy."
				: mode === "full"
					? "Mouse mode set to full. Nakata click events work; native selection is limited; no drag-copy."
					: mode === "copy"
						? "Mouse mode set to copy. Nakata click events + drag-select copies to the clipboard."
						: "Mouse mode set to off. Terminal handles mouse normally.";
		deps.turnState.apply({ type: "system", content: note, isError: false });
		deps.requestRender();
	};

	const startTipRotation = (): void => {
		if (rotateTipTimer) return;
		rotateTipTimer = setInterval(() => {
			let next = pickTip();
			if (COMPOSER_TIPS.length > 1) {
				let guard = 0;
				while (next === rotatingTip && guard < 16) {
					next = pickTip();
					guard += 1;
				}
			}
			rotatingTip = next;
			deps.requestRender();
		}, tipIntervalMs);
		rotateTipTimer.unref?.();
	};

	const dispose = (): void => {
		if (rotateTipTimer) {
			clearInterval(rotateTipTimer);
			rotateTipTimer = null;
		}
	};

	return {
		getTheme: () => theme,
		getThemeName: () => loadedThemeName,
		applyTheme,
		getMouseMode: () => mouseMode,
		applyMouseMode,
		wizardMouseEnter,
		wizardMouseExit,
		getWelcomeTip: () => welcomeTip,
		getRotatingTip: () => rotatingTip,
		startTipRotation,
		dispose,
	};
}
