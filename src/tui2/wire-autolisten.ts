// Non-blocking Wire auto-listen retry loop extracted from src/tui2/entry.ts.
// Keeps the TUI process visible on the Wire relay across restarts/races without
// delaying the first rendered frame.

import { loadSessionMeta } from "../session/meta.ts";
import { configureWireIdentityContext } from "../tools/wire.ts";
import {
	isWireIdentityPrepared,
	isWireListening,
	prepareWireIdentity,
	shouldAutoListenWire,
	startWireListener,
} from "../tools/wire-listener-singleton.ts";
import { resolveWireRelay } from "../tools/wire-relay-config.ts";

export interface WireAutoListenDeps {
	getCwd: () => string;
	getSessionId: () => string;
	env?: NodeJS.ProcessEnv;
	retryIntervalMs?: number;
	shouldAutoListen?: () => boolean;
	isIdentityPrepared?: () => boolean;
	prepareIdentity?: (relay: string) => Promise<unknown>;
	resolveRelay?: () => string;
	configureIdentity?: (opts: { cwd: string; name?: string }) => void;
	readTitle?: (cwd: string, sessionId: string) => string | undefined;
	isListening?: () => boolean;
	startListener?: (relay: string) => void;
}

/**
 * Start the deferred Wire auto-listen probe + 5s retry timer (opt-out via
 * `SVELKA_WIRE_AUTOLISTEN=0`). Returns `ensureNow` and `dispose`.
 */
export function startWireAutoListen(deps: WireAutoListenDeps) {
	const env = deps.env ?? process.env;
	const disabled = /^(0|false|off|no)$/i.test(env.SVELKA_WIRE_AUTOLISTEN ?? "");
	const shouldListen = deps.shouldAutoListen ?? shouldAutoListenWire;
	const isPrepared = deps.isIdentityPrepared ?? isWireIdentityPrepared;
	const prepare = deps.prepareIdentity ?? prepareWireIdentity;
	const resolveRelay = deps.resolveRelay ?? resolveWireRelay;
	const configure = deps.configureIdentity ?? configureWireIdentityContext;
	const readTitle =
		deps.readTitle ?? ((cwd: string, id: string) => loadSessionMeta(cwd, id).title);
	const isListening = deps.isListening ?? isWireListening;
	const startListener = deps.startListener ?? startWireListener;

	const ensureNow = (): void => {
		if (disabled || !shouldListen()) return;
		const relay = resolveRelay();
		if (!isPrepared()) {
			void prepare(relay).then(ensureNow, () => {});
			return;
		}
		try {
			const cwd = deps.getCwd();
			configure({ cwd, name: readTitle(cwd, deps.getSessionId()) });
			if (isListening()) return;
			startListener(relay);
		} catch {
			/* transient failure: the retry timer below will try again */
		}
	};

	const initialTimer = setTimeout(ensureNow, 0);
	initialTimer.unref?.();
	const retryTimer = disabled
		? null
		: setInterval(ensureNow, deps.retryIntervalMs ?? 5_000);
	retryTimer?.unref?.();

	return {
		disabled,
		ensureNow,
		dispose: () => {
			clearTimeout(initialTimer);
			if (retryTimer) clearInterval(retryTimer);
		},
	};
}
