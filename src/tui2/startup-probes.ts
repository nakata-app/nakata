// Background startup timers & non-blocking npm update probes extracted from
// src/tui2/entry.ts: custom status-line poller, idle away-summary timer, and
// startup update notice / interactive upgrade prompt.

import { execFile } from "node:child_process";
import {
	checkForUpdate,
	latestVersionFromRegistry,
	upgradeDecision,
} from "../commands/builtin/upgrade.ts";
import { dispatchCommand } from "../commands/dispatch.ts";
import type { CommandContext, CommandRegistry } from "../commands/index.ts";
import { loadSettings, persistTuiSkipUpdatePrompt } from "../config/settings.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import type { LLMProvider } from "../provider/provider.ts";
import {
	buildAwaySummary,
	formatRecapCard,
	isRecapCurrent,
	shouldRecap,
} from "../recap/recap.ts";
import { readSession } from "../session/store.ts";
import { resolveShellCommand } from "../tools/shell.ts";
import type { ConversationMessage } from "../types/core.ts";
import { SVELKA_VERSION } from "../version.ts";

export interface CustomStatusPollerDeps {
	getCommand: () => string | undefined;
	getCwd: () => string;
	setCustomStatusText: (text: string) => void;
	requestRender: () => void;
	intervalMs?: number;
}

/** Poll `runtime.statusLineCmd` every 10s (non-blocking) for footer status text. */
export function startCustomStatusPoller(
	deps: CustomStatusPollerDeps,
): ReturnType<typeof setInterval> {
	const refreshCustomStatus = (): void => {
		const cmd = deps.getCommand();
		if (!cmd) return;
		const shell = resolveShellCommand(cmd);
		execFile(
			shell.file,
			shell.args,
			{ cwd: deps.getCwd(), timeout: 4000, maxBuffer: 1 << 20 },
			(_err, stdout) => {
				if (typeof stdout === "string") {
					deps.setCustomStatusText(stdout.split(/\r?\n/)[0]?.trimEnd() ?? "");
					deps.requestRender();
				}
			},
		);
	};
	return setInterval(refreshCustomStatus, deps.intervalMs ?? 10_000);
}

export interface AwayRecapTimerDeps {
	getCwd: () => string;
	getSessionId: () => string;
	getProvider: () => LLMProvider;
	getModel: () => string;
	isBusy: () => boolean;
	getLastActivity: () => number;
	getRecapFired: () => boolean;
	setRecapFired: (fired: boolean) => void;
	turnState: Pick<TurnState, "apply" | "removeSystemRows">;
	requestRender: () => void;
	env?: NodeJS.ProcessEnv;
	intervalMs?: number;
	now?: () => number;
	readPrior?: (sessionId: string, cwd: string) => ConversationMessage[];
	summarize?: typeof buildAwaySummary;
}

/**
 * Check idle away-summary condition once every 30s (or on demand via `tick`)
 * when SVELKA_AWAY_SUMMARY=1, pinning session identity across the async LLM
 * call so a stale recap can never leak onto a newly resumed session.
 */
export function createAwayRecapController(deps: AwayRecapTimerDeps) {
	const env = deps.env ?? process.env;
	const now = deps.now ?? Date.now;
	const readPrior =
		deps.readPrior ??
		((sessionId: string, cwd: string) =>
			readSession(sessionId, cwd, undefined, 2000) as ConversationMessage[]);
	const summarize = deps.summarize ?? buildAwaySummary;

	const tick = async (): Promise<boolean> => {
		if (env.SVELKA_AWAY_SUMMARY !== "1") return false;
		if (deps.isBusy() || deps.getRecapFired()) return false;
		if (!shouldRecap(deps.getLastActivity(), now())) return false;
		deps.setRecapFired(true);
		const recapSessionId = deps.getSessionId();
		const prior = readPrior(recapSessionId, deps.getCwd());
		try {
			const recapModel = env.SVELKA_RECAP_MODEL || deps.getModel();
			const recap = await summarize(prior, deps.getProvider(), recapModel);
			if (recap && isRecapCurrent(recapSessionId, deps.getSessionId())) {
				deps.turnState.removeSystemRows("※ recap:");
				deps.turnState.apply({
					type: "system",
					content: formatRecapCard(recap),
					isError: false,
				});
				deps.requestRender();
				return true;
			}
		} catch {
			/* best-effort idle recap */
		}
		return false;
	};

	const timer = setInterval(() => {
		void tick();
	}, deps.intervalMs ?? 30_000);
	timer.unref?.();

	return {
		tick,
		dispose: () => clearInterval(timer),
	};
}

export interface StartupUpdateProbesDeps {
	getCwd: () => string;
	getAskUser: () =>
		| ((q: {
				question: string;
				header?: string;
				options: Array<{ label: string }>;
		  }) => Promise<string[]>)
		| undefined;
	commandRegistry: CommandRegistry;
	getLiveContext: () => CommandContext;
	turnState: Pick<TurnState, "apply">;
	requestRender: () => void;
	/** Optional overrides for deterministic unit tests. */
	checkNotice?: () => Promise<string | null>;
	fetchLatestVersion?: () => Promise<string | null>;
	currentVersion?: string;
	loadSkipPref?: (cwd: string) => boolean;
	persistSkipPref?: () => void;
	runUpgrade?: () => Promise<{ kind: string; content?: string; isError?: boolean }>;
}

/**
 * Run both fire-and-forget startup update probes without blocking boot:
 * 1) passive notice (`checkForUpdate`)
 * 2) interactive "Update now / Skip / Skip forever" prompt when newer exists.
 */
export async function runStartupUpdateProbes(deps: StartupUpdateProbesDeps): Promise<void> {
	const checkNotice = deps.checkNotice ?? checkForUpdate;
	const noticePromise = Promise.resolve(checkNotice())
		.then((notice) => {
			if (notice) {
				deps.turnState.apply({ type: "system", content: notice, isError: false });
				deps.requestRender();
			}
		})
		.catch(() => {
			/* best-effort update probe */
		});

	const promptPromise = (async () => {
		let skip = false;
		try {
			skip = deps.loadSkipPref
				? deps.loadSkipPref(deps.getCwd())
				: (loadSettings(deps.getCwd()).settings as { tui?: { skipUpdatePrompt?: boolean } })
						.tui?.skipUpdatePrompt === true;
		} catch {
			return;
		}
		if (skip) return;
		const latest = await (deps.fetchLatestVersion ?? latestVersionFromRegistry)();
		if (latest === null) return;
		const version = deps.currentVersion ?? SVELKA_VERSION;
		if (upgradeDecision(version, latest) !== "upgrade") return;
		const askUser = deps.getAskUser();
		if (!askUser) return;
		const picked = await askUser({
			question: `Update Nakata to ${latest}? (you have ${version})`,
			header: "A new release is available",
			options: [{ label: "Update now" }, { label: "Skip" }, { label: "Skip forever" }],
		});
		const label = picked[0];
		if (label === "Skip forever") {
			(deps.persistSkipPref ?? persistTuiSkipUpdatePrompt)();
			return;
		}
		if (label !== "Update now") return;
		const res = deps.runUpgrade
			? await deps.runUpgrade()
			: await dispatchCommand(
					deps.commandRegistry,
					"upgrade",
					[],
					"/upgrade",
					deps.getLiveContext(),
				);
		if (res.kind !== "local" && res.kind !== "jsx") return;
		deps.turnState.apply({
			type: "system",
			content: res.content ?? "",
			isError: res.kind === "local" && Boolean(res.isError),
		});
		deps.requestRender();
	})().catch(() => {
		/* best-effort interactive update probe */
	});

	await Promise.all([noticePromise, promptPromise]);
}
