import { expect, test } from "bun:test";
import { fetchOllamaTags } from "../provider/ollama-tags.ts";
import {
	MODEL_PANEL_TABS,
	type ModelPanelView,
	modelPanelFilteredList,
	renderModelPanel,
} from "./models-panel.ts";
import { createOverlayKeyHandler, type OverlayKeyDeps } from "./shared/overlay-keys.ts";
import { createSubmitHandler, type SubmitDeps } from "./shared/submit-handler.ts";
import type { Theme } from "./shared/theme.ts";
import { getTheme } from "./shared/theme.ts";

const theme: Theme = getTheme(undefined);

function panel(overrides: Partial<ModelPanelView> = {}): ModelPanelView {
	return {
		tab: "catalog",
		focus: "tabs",
		current: "ollama/glm-5.3",
		catalog: ["ollama/glm-5.3", "ollama/kimi-k3"],
		catalogQuery: "",
		catalogSelected: 0,
		ollamaStatus: "up",
		ollamaBase: "http://localhost:11434",
		ollamaModels: [
			{
				name: "hf.co/acme/tiny:Q4_K_M",
				sizeBytes: 5_000_000_000,
				quantization: "Q4_K_M",
				family: "qwen3",
			},
			{ name: "smollm2:135m", sizeBytes: 88_000_000, quantization: "Q2_K", family: "llama" },
		],
		ollamaSelected: 0,
		ollamaQuery: "",
		pullPrompt: false,
		pullInput: "",
		pullState: null,
		...overrides,
	};
}

/** Strip ANSI escapes so assertions match visible text. */
function plain(lines: string[]): string[] {
	return lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
}

// ---------------------------------------------------------------------------
// provider/ollama-tags.ts
// ---------------------------------------------------------------------------

test("fetchOllamaTags parses and sorts /api/tags models", async () => {
	const fetchImpl = async () => ({
		ok: true,
		text: async () =>
			JSON.stringify({
				models: [
					{
						name: "zeta:latest",
						size: 3_000_000_000,
						modified_at: "2026-11-20T10:00:00Z",
						details: { quantization_level: "Q4_K_M", families: ["llama"] },
					},
					{ name: "alpha:1b", size: 1_000_000, details: { quantization_level: "F16" } },
				],
			}),
	});
	const res = await fetchOllamaTags({ base: "http://localhost:11434/", fetchImpl });
	expect(res?.base).toBe("http://localhost:11434");
	expect(res?.models.map((m) => m.name)).toEqual(["alpha:1b", "zeta:latest"]);
	expect(res?.models[1]?.quantization).toBe("Q4_K_M");
	expect(res?.models[1]?.family).toBe("llama");
});

test("fetchOllamaTags never throws: non-ok, bad JSON, and fetch rejection all resolve null", async () => {
	expect(
		await fetchOllamaTags({ fetchImpl: async () => ({ ok: false, text: async () => "" }) }),
	).toBeNull();
	expect(
		await fetchOllamaTags({ fetchImpl: async () => ({ ok: true, text: async () => "not json" }) }),
	).toBeNull();
	expect(
		await fetchOllamaTags({
			fetchImpl: async () => {
				throw new Error("daemon down");
			},
		}),
	).toBeNull();
});

test("fetchOllamaTags honours OLLAMA_BASE_URL env routing", async () => {
	const seen: string[] = [];
	const res = await fetchOllamaTags({
		env: { OLLAMA_BASE_URL: "http://127.0.0.1:11439" },
		fetchImpl: async (url: string) => {
			seen.push(url);
			return { ok: true, text: async () => JSON.stringify({ models: [] }) };
		},
	});
	expect(seen[0]).toBe("http://127.0.0.1:11439/api/tags");
	expect(res?.models).toEqual([]);
});

// ---------------------------------------------------------------------------
// models-panel.ts rendering
// ---------------------------------------------------------------------------

test("tab strip renders both tabs with the focus pill", () => {
	const out = plain(renderModelPanel(panel(), 80, theme));
	expect(out.join("\n")).toContain("Catalog");
	expect(out.join("\n")).toContain("Ollama");
	// focus=tabs shows the bracketed pill on the active tab.
	expect(out[1]).toContain("[ ● Catalog ]");
});

test("catalog tab delegates to the model picker rendering", () => {
	const out = plain(renderModelPanel(panel(), 80, theme));
	expect(out.join("\n")).toContain("Select model");
});

test("ollama tab shows status, base, model rows and size", () => {
	const p = panel({ tab: "ollama", focus: "content" });
	const out = plain(renderModelPanel(p, 80, theme)).join("\n");
	expect(out).toContain("Ollama  ● up — http://localhost:11434 · 2 models");
	expect(out).toContain("hf.co/acme/tiny:Q4_K_M");
	expect(out).toContain("5.0 GB");
	expect(out).toContain("local daemon (no key needed)");
});

test("ollama tab marks the current local model", () => {
	const p = panel({ tab: "ollama", current: "ollama/smollm2:135m", ollamaSelected: 1 });
	const out = plain(renderModelPanel(p, 80, theme)).join("\n");
	expect(out).toContain("✓ current");
});

test("ollama tab down status shows the daemon hint", () => {
	const p = panel({ tab: "ollama", ollamaStatus: "down", ollamaModels: [] });
	const out = plain(renderModelPanel(p, 80, theme)).join("\n");
	expect(out).toContain("● down — http://localhost:11434");
	expect(out).toContain("ollama serve");
});

test("pull prompt and pull states render", () => {
	const p = panel({ tab: "ollama", pullPrompt: true, pullInput: "qwen3:8b" });
	expect(plain(renderModelPanel(p, 80, theme)).join("\n")).toContain("Pull model › qwen3:8b");
	const q = panel({ tab: "ollama", pullState: { model: "x", status: "34%", done: false } });
	expect(plain(renderModelPanel(q, 80, theme)).join("\n")).toContain("pulling x — 34%");
	const e = panel({ tab: "ollama", pullState: { model: "x", status: "no space", error: true } });
	const eText = plain(renderModelPanel(e, 80, theme)).join("\n");
	expect(eText).toContain("✗ x — no space");
});

test("filtering: ollama query narrows the list, catalog query narrows by id", () => {
	const p = panel({ tab: "ollama", ollamaQuery: "smollm" });
	expect(modelPanelFilteredList(p).ollama.map((m) => m.name)).toEqual(["smollm2:135m"]);
	const c = panel({ catalogQuery: "kimi" });
	expect(modelPanelFilteredList(c).catalog).toEqual(["ollama/kimi-k3"]);
});

// ---------------------------------------------------------------------------
// overlay-keys.ts: ordinary key routing for the panel
// ---------------------------------------------------------------------------

function keyHarness(p: ModelPanelView, overrides: Partial<OverlayKeyDeps> = {}) {
	let renders = 0;
	const tests: string[] = [];
	const refreshes: ModelPanelView[] = [];
	const deps = {
		// Overlays that are checked before the panel branch in the chain.
		getReverseSearch: () => null,
		getBtwOverlay: () => null,
		getAnswerOverlay: () => null,
		getImageWizard: () => null,
		getWhatsAppSetup: () => null,
		getThemePicker: () => null,
		getModelPicker: () => null,
		getModelPanel: () => p,
		runPanelModelTest: (id: string) => {
			tests.push(id);
		},
		refreshPanelOllama: (panelArg: ModelPanelView) => {
			refreshes.push(panelArg);
		},
		requestRender: () => {
			renders += 1;
		},
		...overrides,
	} as unknown as OverlayKeyDeps;
	return {
		handler: createOverlayKeyHandler(deps),
		tests: () => tests,
		refreshes: () => refreshes,
		renders: () => renders,
	};
}

test("Tab toggles focus; arrows at focus=tabs cycle tabs", () => {
	const p = panel();
	const h = keyHarness(p);
	h.handler({ type: "overlay-key", key: "\t" });
	expect(p.focus).toBe("content");
	h.handler({ type: "overlay-key", key: "\t" });
	expect(p.focus).toBe("tabs");
	h.handler({ type: "overlay-key", key: "\x1b[C" });
	expect(p.tab).toBe("ollama");
	expect(p.ollamaSelected).toBe(0);
	h.handler({ type: "overlay-key", key: "\x1b[D" });
	expect(p.tab).toBe("catalog");
});

test("typing filters the active tab; backspace trims", () => {
	const p = panel({ tab: "ollama", focus: "content" });
	const h = keyHarness(p);
	for (const ch of ["s", "m", "o"]) h.handler({ type: "overlay-key", key: ch });
	expect(p.ollamaQuery).toBe("smo");
	expect(modelPanelFilteredList(p).ollama.map((m) => m.name)).toEqual(["smollm2:135m"]);
	h.handler({ type: "overlay-key", key: "\x7f" });
	expect(p.ollamaQuery).toBe("sm");
});

test("t tests the selected catalog model; p opens the pull prompt and routes typing into it", () => {
	const p = panel();
	const h = keyHarness(p);
	h.handler({ type: "overlay-key", key: "t" });
	expect(h.tests()).toEqual(["ollama/glm-5.3"]);
	p.tab = "ollama";
	h.handler({ type: "overlay-key", key: "p" });
	expect(p.pullPrompt).toBe(true);
	for (const ch of ["a", "-", "b"]) h.handler({ type: "overlay-key", key: ch });
	expect(p.pullInput).toBe("a-b");
	h.handler({ type: "overlay-key", key: "\x7f" });
	expect(p.pullInput).toBe("a-");
});

test("r refreshes the ollama snapshot", () => {
	const p = panel({ tab: "ollama" });
	const h = keyHarness(p);
	h.handler({ type: "overlay-key", key: "r" });
	expect(h.refreshes()).toEqual([p]);
});

test("failed test/refresh deps are contained and never escape the input loop", () => {
	const p = panel({ tab: "ollama" });
	const h = keyHarness(p, {
		runPanelModelTest: () => {
			throw new Error("provider unavailable");
		},
		refreshPanelOllama: () => {
			throw new Error("settings are read-only");
		},
	});
	expect(() => h.handler({ type: "overlay-key", key: "r" })).not.toThrow();
	p.tab = "catalog";
	expect(() => h.handler({ type: "overlay-key", key: "t" })).not.toThrow();
});

// ---------------------------------------------------------------------------
// submit-handler.ts: Enter resolution for the panel
// ---------------------------------------------------------------------------

/** Minimal runtime deps for createSubmitHandler up to the panel branch. */
function submitDeps(p: ModelPanelView, extra: Partial<SubmitDeps> = {}) {
	const applied: string[] = [];
	const pulls: string[] = [];
	let closed: ModelPanelView | null | undefined;
	let renders = 0;
	const deps = {
		setTranscriptScroll: () => {},
		getInputText: () => "",
		getReverseSearch: () => null,
		getBtwOverlay: () => null,
		getAnswerOverlay: () => null,
		getImageWizard: () => null,
		getWhatsAppSetup: () => null,
		getModelPicker: () => null,
		getModelPanel: () => p,
		setModelPanel: (v: ModelPanelView | null) => {
			closed = v;
		},
		applyModel: (id: string) => {
			applied.push(id);
		},
		startPanelPull: (panelArg: ModelPanelView) => {
			pulls.push(panelArg.pullInput);
		},
		getPendingCothinkModel: () => null,
		requestRender: () => {
			renders += 1;
		},
		...extra,
	} as unknown as SubmitDeps;
	return { deps, applied: () => applied, pulls: () => pulls, closed: () => closed, renders: () => renders };
}

test("Enter on the catalog tab applies the selected id and closes the panel", () => {
	const p = panel({ catalogSelected: 1 });
	const h = submitDeps(p);
	createSubmitHandler(h.deps)();
	expect(h.applied()).toEqual(["ollama/kimi-k3"]);
	expect(h.closed()).toBeNull();
});

test("Enter on the ollama tab applies the ollama/-prefixed local model", () => {
	const p = panel({ tab: "ollama", ollamaSelected: 1 });
	const h = submitDeps(p);
	createSubmitHandler(h.deps)();
	expect(h.applied()).toEqual(["ollama/smollm2:135m"]);
});

test("Enter in the pull prompt starts the pull, clears the prompt, and keeps the panel open", () => {
	const p = panel({ tab: "ollama", pullPrompt: true, pullInput: "qwen3:8b" });
	const h = submitDeps(p, {
		setModelPanel: () => {
			throw new Error("panel must stay open during pull");
		},
	});
	createSubmitHandler(h.deps)();
	expect(h.pulls()).toEqual(["qwen3:8b"]);
	expect(p.pullPrompt).toBe(false);
	expect(p.pullInput).toBe("");
	expect(h.renders()).toBeGreaterThan(0);
});

test("a throwing startPanelPull is contained by the submit path", () => {
	const p = panel({ tab: "ollama", pullPrompt: true, pullInput: "x" });
	const h = submitDeps(p, {
		startPanelPull: () => {
			throw new Error("network stack unavailable");
		},
	});
	expect(() => createSubmitHandler(h.deps)()).not.toThrow();
	expect(p.pullPrompt).toBe(false);
});

test("MODEL_PANEL_TABS order is fixed so tab cycling is deterministic", () => {
	expect(MODEL_PANEL_TABS).toEqual(["catalog", "ollama"]);
});
