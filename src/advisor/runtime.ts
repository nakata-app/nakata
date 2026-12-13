// Svelka Advisor — canonical runtime factory.
//
// ONE construction path for every entrypoint (TUI, headless, and future browser).
// Given the merged settings + a small runtime context, it resolves config, picks
// a provider through the AdvisorProvider abstraction, wires the status event sink
// to the caller's surface, and returns a ready CheckpointRunner plus the object
// shape runQuery expects at opts.advisor.
//
// Hard rules honoured here:
//   - Disabled (or absent) → returns null. No provider, no runner, no store
//     touched, no status, no MCP/browser dependency. Existing behavior intact.
//   - The factory knows NOTHING about browser/DOM/ChatGPT. Provider selection is
//     purely through AdvisorProvider ids.
//   - Manual provider needs a verdict source. If enabled+manual but no source is
//     supplied (e.g. non-interactive headless), the factory returns null and
//     reports why via onDiagnostic — it must NEVER hand back a runner that would
//     block the worker forever.

import { CheckpointRunner } from "./checkpoint-runner.ts";
import { type AdvisorConfig, resolveAdvisorConfig } from "./config.ts";
import { AdvisorContext } from "./context.ts";
import type { AdvisorEventSink } from "./events.ts";
import {
	type AdvisorProvider,
	ManualAdvisorProvider,
	type ManualVerdictSource,
} from "./provider.ts";
import {
	ChatGptBrowserAdvisorProvider,
	type ChatGptBrowserOptions,
} from "./providers/chatgpt-browser.ts";
import { ChatGptNativeAxAdvisorProvider } from "./providers/chatgpt-native-ax.ts";
import { makeStatusEventSink, teeEventSinks } from "./status.ts";
import { AdvisorStore } from "./store.ts";

export interface AdvisorRuntimeContext {
	/** Repo root; advisor state lives under <cwd>/.svelka/advisor. */
	cwd: string;
	/** Task/session id for checkpoints. */
	taskId: string;
	/** The active goal (for the final_audit checkpoint). */
	goal: string;
	/** Where concise status lines go (TUI system event / headless stderr). */
	onStatus?: (line: string) => void;
	/** Non-fatal diagnostics (why the advisor stayed off, etc.). */
	onDiagnostic?: (line: string) => void;
	/** Cancellation (worker cancel / shutdown). */
	signal?: AbortSignal;
	/**
	 * Manual verdict source, required when provider === "manual". The entrypoint
	 * supplies this (interactive prompt in TUI, a file/pipe in headless). Absent
	 * → the manual provider cannot obtain a verdict, so the factory disables the
	 * advisor rather than risk a deadlock.
	 */
	manualVerdictSource?: ManualVerdictSource;
	/** Extra event sink (e.g. audit/telemetry) fanned in beside status. */
	extraEventSink?: AdvisorEventSink;
	/** Options for the chatgpt-browser provider (profile dir, conversation URL). */
	chatgpt?: ChatGptBrowserOptions;
}

export interface AdvisorRuntime {
	config: AdvisorConfig;
	provider: AdvisorProvider;
	runner: CheckpointRunner;
	eventSink: AdvisorEventSink;
	/** Ready to spread onto QueryOptions.advisor. */
	queryOption: {
		enabled: true;
		runner: CheckpointRunner;
		goal: string;
		taskId: string;
	};
}

/**
 * Build the advisor runtime, or return null when the advisor is off / cannot be
 * safely activated. Never throws for ordinary "disabled" cases.
 */
export function createAdvisorRuntime(
	settings: Record<string, unknown>,
	rc: AdvisorRuntimeContext,
): AdvisorRuntime | null {
	const config = resolveAdvisorConfig(settings);
	if (!config.enabled) return null; // fully inert when disabled

	// Provider selection through the abstraction. Only "manual" today; a browser
	// provider registers here in M2 with no other change.
	let provider: AdvisorProvider;
	if (config.provider === "manual") {
		if (!rc.manualVerdictSource) {
			rc.onDiagnostic?.(
				"advisor: enabled with provider=manual but no verdict source in this " +
					"context; staying inactive to avoid a blocking wait.",
			);
			return null;
		}
		provider = new ManualAdvisorProvider(rc.manualVerdictSource);
	} else if (config.provider === "chatgpt-browser") {
		// Provider-specific config comes from settings.advisor.chatgpt; rc.chatgpt
		// (if supplied by the entrypoint) overrides. The factory reads it so
		// entrypoints stay provider-agnostic.
		const fromSettings =
			((settings.advisor as Record<string, unknown> | undefined)?.chatgpt as
				| ChatGptBrowserOptions
				| undefined) ?? {};
		const browser = new ChatGptBrowserAdvisorProvider({
			...fromSettings,
			...(rc.chatgpt ?? {}),
		});
		if (!browser.isAvailable()) {
			rc.onDiagnostic?.(
				"advisor: provider=chatgpt-browser but Playwright is not installed; " +
					"staying inactive. Install Playwright under ~/.nakata/node_modules.",
			);
			return null;
		}
		provider = browser;
	} else if (config.provider === "chatgpt-native-ax") {
		// Canonical M2.5 transport: native macOS AX via a spawned Swift helper.
		// Provider-specific config from settings.advisor.chatgpt (shared shape);
		// rc overrides if supplied. Evidence context is the read-only advisor store.
		const fromSettings =
			((settings.advisor as Record<string, unknown> | undefined)?.chatgpt as
				| { composerDesc?: string; sendMarkerDesc?: string }
				| undefined) ?? {};
		const evStore = new AdvisorStore({ root: rc.cwd });
		const native = new ChatGptNativeAxAdvisorProvider({
			evidenceContext: new AdvisorContext({ root: rc.cwd, store: evStore }),
			composerDesc: fromSettings.composerDesc,
			sendMarkerDesc: fromSettings.sendMarkerDesc,
		});
		if (!native.isAvailable()) {
			rc.onDiagnostic?.(
				"advisor: provider=chatgpt-native-ax but native AX transport is " +
					"unavailable (needs macOS + swiftc); staying inactive.",
			);
			return null;
		}
		provider = native;
	} else {
		rc.onDiagnostic?.(
			`advisor: unknown provider "${config.provider}"; staying inactive.`,
		);
		return null;
	}

	const statusSink = makeStatusEventSink(rc.onStatus ?? (() => {}));
	const eventSink: AdvisorEventSink = rc.extraEventSink
		? teeEventSinks(statusSink, rc.extraEventSink)
		: statusSink;

	const store = new AdvisorStore({ root: rc.cwd });
	const runner = new CheckpointRunner(store, provider, config, eventSink);

	return {
		config,
		provider,
		runner,
		eventSink,
		queryOption: { enabled: true, runner, goal: rc.goal, taskId: rc.taskId },
	};
}
