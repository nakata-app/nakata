/**
 * Model, effort, live model-ping, and local Ollama catalog/pull controller
 * for TUI2. Keeps provider switching, entitlement checks, and async race
 * guards out of entry.ts.
 */

import { enforceProviderAccess } from "../account/enforce.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { computeSimpleEnvInfo } from "../prompts/system.ts";
import {
	createProviderChain,
	credentialsMessage,
	hasCredentials,
	isPistachioManagedRoute,
	resolveProviderConfig,
} from "../provider/index.ts";
import { fetchOllamaTags } from "../provider/ollama-tags.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { localOllamaBase } from "../provider/vision.ts";
import type { ModelPanelView } from "./models-panel.ts";
import { modelSwitchMessage, type TuiRuntime } from "./shared/index.tsx";
import { saveModelName } from "./shared/modelPersist.ts";
import type { ModelPickerView } from "./view.ts";

export interface ModelControllerDeps {
	runtime: TuiRuntime;
	turnState: TurnState;
	runTurnDeps: {
		model: string;
		providerRef: { current: LLMProvider };
		modelRef: { current: string };
		systemPromptRef: { current: string };
	};
	getEffort: () => string;
	setEffort: (level: string) => void;
	getModelPicker: () => ModelPickerView | null;
	getModelPanel: () => ModelPanelView | null;
	requestRender: () => void;
}

export interface ModelController {
	applyModel: (id: string) => void;
	applyEffort: (level: string) => void;
	runModelPing: (
		id: string,
		getView: () => { test?: string; testFor?: string } | null,
	) => void;
	runModelPickTest: (id: string) => void;
	runPanelModelTest: (id: string) => void;
	refreshOllamaModels: (p: ModelPanelView) => void;
	startOllamaPull: (p: ModelPanelView) => void;
}

/** Create the TUI2 model/effort/Ollama controller bound to mutable entry state. */
export function createModelController(deps: ModelControllerDeps): ModelController {
	const { runtime, turnState, runTurnDeps, requestRender } = deps;

	// Monotonic call id for the model-picker live ping so slow replies from
	// earlier calls cannot overwrite newer pings targeting the same model id.
	let modelPickTestSeq = 0;

	const applyModel = (id: string): void => {
		if (!id || id === runtime.model) return;
		const pc = resolveProviderConfig(id, { explicit: true });
		if (!hasCredentials(pc)) {
			turnState.apply({
				type: "system",
				content: `❌ Model değiştirilemedi: "${id}" (${pc.type}) için API anahtarı veya rota yapılandırması bulunamadı (${credentialsMessage(pc)}). Aktif model korunuyor: ${runtime.model}`,
				isError: true,
			});
			requestRender();
			return;
		}
		const previousModel = runtime.model;
		if (process.env.SVELKA_PROVIDER?.trim()) process.env.SVELKA_PROVIDER = pc.type;
		runtime.provider = createProviderChain(pc);
		runtime.model = pc.model;
		runTurnDeps.model = pc.model;
		runTurnDeps.providerRef.current = runtime.provider;
		runTurnDeps.modelRef.current = runtime.model;
		saveModelName(pc.model);
		turnState.apply({ type: "system", content: modelSwitchMessage(pc), isError: false });
		// Entitlement enforcement on the REAL path (CONTRACT A): for a
		// Pistachio-managed gateway route, verify account entitlement before any
		// request; denial leaves the model selected and surfaces an error.
		if (isPistachioManagedRoute(pc)) {
			void (async () => {
				try {
					const decision = await enforceProviderAccess(pc);
					if (!decision.allowed) {
						turnState.apply({
							type: "system",
							content: decision.message,
							isError: true,
						});
						requestRender();
					}
				} catch {
					/* enforcement is best-effort; a check failure must not crash the switch */
				}
			})();
		}
		void (async () => {
			const [oldEnvInfo, newEnvInfo] = await Promise.all([
				computeSimpleEnvInfo(previousModel),
				computeSimpleEnvInfo(pc.model),
			]);
			runtime.systemPrompt = runtime.systemPrompt.replace(oldEnvInfo, newEnvInfo);
			runTurnDeps.systemPromptRef.current = runtime.systemPrompt;
		})();
		requestRender();
	};

	const applyEffort = (level: string): void => {
		if (!level || level === deps.getEffort()) return;
		process.env.SVELKA_EFFORT = level;
		deps.setEffort(level);
		runtime.provider = createProviderChain(
			// Effort changes must retain the user's explicit model-routing choice.
			resolveProviderConfig(runtime.model, { explicit: true }),
		);
		runTurnDeps.providerRef.current = runtime.provider;
		turnState.apply({
			type: "system",
			content: `Effort level: ${level} (applied live for this session).`,
			isError: false,
		});
		requestRender();
	};

	/** Live "ping" core shared by the model picker and the Models panel. */
	const runModelPing = (
		id: string,
		getView: () => { test?: string; testFor?: string } | null,
	): void => {
		const view = getView();
		if (!view) return;
		view.testFor = id;
		const seq = ++modelPickTestSeq;
		const pc = resolveProviderConfig(id, { explicit: true });
		if (pc.apiKey.length === 0) {
			view.test = "(no API key configured for this provider)";
			requestRender();
			return;
		}
		view.test = "…";
		requestRender();
		const provider = createProviderChain(pc);
		let aborted = false;
		const abort = new AbortController();
		const timeout = setTimeout(() => {
			aborted = true;
			abort.abort();
		}, 15_000);
		const finish = (text: string) => {
			clearTimeout(timeout);
			const current = getView();
			if (!current || current.testFor !== id) return;
			if (seq !== modelPickTestSeq) return;
			if (aborted && !text.startsWith("(timeout)")) return;
			current.test = text.slice(0, 1600);
			requestRender();
		};
		void provider
			.completeSync({
				model: pc.model,
				systemPrompt: "Reply in one short sentence. Be direct, no preamble.",
				messages: [{ type: "user", content: "Ping. What model are you?" }],
				tools: [],
				maxTokens: pc.maxTokens ?? 512,
				signal: abort.signal,
			})
			.then((text) => finish(aborted ? "(timeout)" : String(text ?? "(empty reply)")))
			.catch((e) =>
				finish(
					aborted
						? "(timeout)"
						: `(error: ${e instanceof Error ? e.message : String(e)})`,
				),
			);
	};

	const runModelPickTest = (id: string): void => {
		runModelPing(id, () => deps.getModelPicker());
	};

	const runPanelModelTest = (id: string): void => {
		runModelPing(id, () => {
			const panel = deps.getModelPanel();
			return panel && panel.tab === "catalog" ? panel : null;
		});
	};

	/** Refresh the Models panel's local Ollama snapshot with stale-view guard. */
	const refreshOllamaModels = (p: ModelPanelView): void => {
		p.ollamaStatus = "checking";
		requestRender();
		void (async () => {
			const result = await fetchOllamaTags({ fetchImpl: globalThis.fetch });
			if (deps.getModelPanel() !== p) return;
			if (result) {
				p.ollamaStatus = "up";
				p.ollamaModels = result.models;
				p.ollamaBase = result.base;
			} else {
				p.ollamaStatus = "down";
			}
			p.ollamaSelected = 0;
			p.ollamaQuery = "";
			requestRender();
		})();
	};

	/** Start a background `ollama pull` streaming NDJSON progress into pullState. */
	const startOllamaPull = (p: ModelPanelView): void => {
		const name = p.pullInput.trim();
		if (!name) return;
		p.pullState = { model: name, status: "starting…" };
		const base = localOllamaBase().replace(/\/$/, "");
		requestRender();
		void (async () => {
			try {
				const res = await fetch(`${base}/api/pull`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ model: name, stream: true }),
				});
				if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buf = "";
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					const lines = buf.split("\n");
					buf = lines.pop() ?? "";
					for (const line of lines) {
						const t = line.trim();
						if (!t) continue;
						try {
							const evt = JSON.parse(t) as { status?: string; error?: string };
							if (deps.getModelPanel() !== p) return;
							if (evt.error) {
								p.pullState = { model: name, status: evt.error, error: true };
							} else if (evt.status === "success") {
								p.pullState = { model: name, status: "pulled", done: true };
								refreshOllamaModels(p);
							} else if (evt.status) {
								p.pullState = { model: name, status: evt.status };
							}
							requestRender();
						} catch {
							// Skip malformed NDJSON line; next chunk re-syncs on newline.
						}
					}
				}
			} catch (e) {
				if (deps.getModelPanel() === p) {
					p.pullState = {
						model: name,
						status: e instanceof Error ? e.message : String(e),
						error: true,
					};
					requestRender();
				}
			}
		})();
	};

	return {
		applyModel,
		applyEffort,
		runModelPing,
		runModelPickTest,
		runPanelModelTest,
		refreshOllamaModels,
		startOllamaPull,
	};
}
