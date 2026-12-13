/**
 * Settings, providers, MCP status, model picker/menu, account menu/auth/usage,
 * status bar, session diff totals, and context breakdown hover popover.
 */

import { accountIdentity } from "./account-profile.js";
import { ctxPopoverRows, formatTokens as formatCtxTokens, localCtxBreakdown } from "./ctx-popover.js";
import { noteOutcome, pickAlternate, providerIssue } from "./model-fallback.js";

export const CONTEXT_LIMIT = 110_000;
export const RECOMMENDED_MODELS = [
	"gemini-4-hydrogen",
	"deepseek-v4-pro",
	"gemini-3.5-flash-lite",
	"anthropic/claude-opus-5.5",
];

/** True for uncensored/abliterated models gated behind 18+ consent. */
export function isUncensoredModel(m) {
	return /^refuseless\//i.test(m) || /abliterated|uncensored/i.test(m);
}

/** Compact status-bar token count ("12.3k tokens" or "500 tokens"). */
export function formatTokens(count) {
	if (count >= 1000) return `${(count / 1000).toFixed(1)}k tokens`;
	return `${count} tokens`;
}

/** Clamped context window usage percentage (0-100). */
export function contextPercent(contextTokens, limit = CONTEXT_LIMIT) {
	if (!contextTokens) return 0;
	return Math.min(100, Math.max(0, Math.round((contextTokens / limit) * 100)));
}

/** Format dollar spend for the account usage popover. */
export function usageMoney(value) {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return "$0.00";
	return n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`;
}

/** Human-friendly label for the active CLI binary path. */
export function engineLabel(path, i18n = (s) => s) {
	const value = String(path || "");
	if (!value) return "nakata (PATH)";
	if (/\.app\/Contents\/MacOS\//.test(value)) return i18n("bundled with the app");
	if (!value.includes("/")) return `${value} (PATH)`;
	return value.replace(/^\/Users\/[^/]+/, "~");
}

/** True when a PostToolUse hook verdict flagged an edit that still landed on disk. */
export function postHookFlagged(entry) {
	return typeof entry?.result === "string" && /\[PostToolUse hook (blocked|halted)\]/.test(entry.result);
}

/** True when an edit tool's change is on disk. */
export function editLanded(entry) {
	return !entry.isError || postHookFlagged(entry);
}

/** Read recently picked models from prefs. */
export function recentModelsList(prefs) {
	try {
		const parsed = JSON.parse(prefs.get("recentModels", "[]"));
		return Array.isArray(parsed) ? parsed.filter((m) => typeof m === "string") : [];
	} catch {
		return [];
	}
}

/** Median recent latency sample for a model, or null if none. */
export function typicalFirstReplyMsFromMap(latencyMap, model) {
	const samples = latencyMap?.[model];
	if (!Array.isArray(samples) || samples.length === 0) return null;
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Setup status bar, diff/usage popovers, settings pages, providers/MCP/plugins,
 * model picker & menu, account menu, auth refresh, and adult consent modal.
 */
export function setupSettingsChrome(deps) {
	const {
		invoke,
		prefs,
		i18n,
		appConfirm,
		showToast,
		pushStatus,
		syncSuggestionPills,
		markActiveProject,
		workspaceCwd,
		getState,
		getActiveThreadId,
		runnerById,
		threadBots,
		editSnapshots,
		isEditTool,
		editDiff,
		showMobileAgentPairCode,
		runPrompt,
		getAskState,
		renderAsk,
		updateBotChip,
		setTitle,
		rawTitle,
		updateSignatureAccess,
		renderSessions,
		renderConversation,
		renderArtifacts,
		defaultModel,
		initialModels,
		schedulePrewarm,
		modeLabels,
		buildPalette,
	} = deps;

	const workspace = document.querySelector("#workspace");
	const permissionMode = document.querySelector("#permission-mode");
	const settingsTheme = document.querySelector("#settings-theme");
	const settingsBin = document.querySelector("#settings-bin");
	const proofState = document.querySelector("#proof-state");
	const proofDetail = document.querySelector("#proof-detail");
	const statusDot = document.querySelector("#status-dot");
	const connectionLabel = document.querySelector("#connection-label");
	const sessionModel = document.querySelector("#session-model");
	const accountLabel = document.querySelector("#account-label");
	const accountLabel2 = document.querySelector("#account-label-2");
	const binLabel = document.querySelector("#bin-label");
	const providerList = document.querySelector("#provider-list");
	const providersRefresh = document.querySelector("#providers-refresh");
	const mcpList = document.querySelector("#mcp-list");
	const mcpRefresh = document.querySelector("#mcp-refresh");
	const onboardingModel = document.querySelector("#onboarding-model");
	const modelPicker = document.querySelector("#model-picker");
	const settingsModel = document.querySelector("#settings-model");
	const sbModel = document.querySelector("#sb-model");
	const sbWorkspace = document.querySelector("#sb-workspace");
	const sbContext = document.querySelector("#sb-context");
	const sbDiff = document.querySelector("#sb-diff");
	const sbDiffSep = document.querySelector("#sb-diff-sep");
	const sbMode = document.querySelector("#sb-mode");
	const sbConn = document.querySelector("#sb-conn");
	const composerUsage = document.querySelector("#composer-usage");
	const composerUsagePct = document.querySelector("#composer-usage-pct");
	const ctxPopover = document.querySelector("#ctx-popover");
	const ctxPopoverRowsEl = document.querySelector("#ctx-popover-rows");
	const ctxPopoverTotalEl = document.querySelector("#ctx-popover-total");
	const settingsDialog = document.querySelector("#settings-view");
	const settingsPageButtons = settingsDialog.querySelectorAll("[data-settings-page]");
	const settingsLanguage = document.querySelector("#settings-language");
	const settingsAdult = document.querySelector("#settings-adult");
	const adultOverlay = document.querySelector("#adult-overlay");
	const adultAgree = document.querySelector("#adult-agree");
	const adultAccept = document.querySelector("#adult-accept");
	const accountFoot = document.querySelector(".sidebar-foot");

	let modelList = [...initialModels];
	let adultConsent = false;
	const modelOverrides = new Map();
	const modelProvider = new Map();
	let providerDownUntil = new Map();
	const providerLastError = new Map();
	const firstReplyClock = new Map();
	let providerStatus = [];
	let providerStatusError = "";
	let mcpStatus = [];
	let mcpStatusError = "";
	let mcpStatusRequest = 0;
	let pluginRequest = 0;
	let lastAccountInfo = null;
	let authCheckedAt = 0;
	let usagePopover = null;
	let accountMenu = null;
	let retryAfterModelPick = null;

	const providerOfModel = (m) => modelProvider.get(m) ?? (m.includes("/") ? m.split("/")[0] : m.split("-")[0]);

	// ---- Status bar, usage popover, session diff --------------------------
	const diffCount = new WeakMap();

	function setRunState(statusText, detail, tone) {
		proofState.textContent = statusText;
		proofDetail.textContent = detail;
		statusDot.className = `status-dot ${tone}`;
		connectionLabel.textContent = statusText;
		sbConn.textContent = statusText;
		syncSuggestionPills();
	}

	function sessionDiffTotals() {
		let added = 0;
		let removed = 0;
		const activeThreadId = getActiveThreadId();
		for (const entry of getState().ledger) {
			if (entry.kind !== "tool" || !isEditTool(entry.name) || !editLanded(entry)) continue;
			const snapshot = editSnapshots.get(`${activeThreadId}:${entry.id}`);
			const hasSnapshot = typeof snapshot === "string";
			let cached = diffCount.get(entry);
			if (!cached || cached.hasSnapshot !== hasSnapshot) {
				const diff = editDiff(entry.name, entry.input, snapshot);
				cached = { hasSnapshot, added: diff?.added ?? 0, removed: diff?.removed ?? 0 };
				diffCount.set(entry, cached);
			}
			added += cached.added;
			removed += cached.removed;
		}
		return { added, removed };
	}

	function renderComposerDiff(added, removed) {
		const el = document.querySelector("#composer-diff");
		if (!el) return;
		const show = added + removed > 0 && document.body.dataset.mode !== "chat";
		el.hidden = !show;
		if (!show) return;
		const plus = document.createElement("span");
		plus.className = "diff-plus";
		plus.textContent = `+${added}`;
		const minus = document.createElement("span");
		minus.className = "diff-minus";
		minus.textContent = `\u2212${removed}`;
		el.replaceChildren(plus, " ", minus);
	}

	function renderSessionDiff() {
		const { added, removed } = sessionDiffTotals();
		renderComposerDiff(added, removed);
		if (!sbDiff) return;
		const show = added + removed > 0;
		sbDiff.hidden = !show;
		if (sbDiffSep) sbDiffSep.hidden = !show;
		if (!show) return;
		sbDiff.replaceChildren();
		const plus = document.createElement("span");
		plus.className = "diff-plus";
		plus.textContent = `+${added}`;
		const minus = document.createElement("span");
		minus.className = "diff-minus";
		minus.textContent = `\u2212${removed}`;
		sbDiff.append(plus, " ", minus, " lines");
	}

	function renderComposerUsage() {
		if (!composerUsage) return;
		const tokens = Math.round(getState().contextTokens || 0);
		const pct = contextPercent(tokens, CONTEXT_LIMIT);
		composerUsagePct.textContent = `${pct}%`;
		composerUsage.style.setProperty("--pct", String(pct));
		const label = `Usage: Context ${tokens.toLocaleString()}, ${pct}% of context window`;
		composerUsage.setAttribute("aria-label", label);
		composerUsage.title = label;
	}

	function renderStatusBar() {
		const activeThreadId = getActiveThreadId();
		const state = getState();
		const bot = threadBots.get(activeThreadId);
		const runsOn = threadModel(activeThreadId);
		const botOwn = Boolean(bot?.model?.trim()) && runsOn !== modelPicker.value;
		const pct = contextPercent(state.contextTokens, CONTEXT_LIMIT);
		sbModel.textContent = runsOn || "model —";
		sessionModel.textContent = runsOn || "";
		sessionModel.title = botOwn ? `${bot.name} runs on its own model` : "";
		modelPicker.title = botOwn ? `${bot.name} uses ${runsOn}; this picker applies to chats without a bot` : "";
		sbWorkspace.textContent = workspace.value.trim() || "~";
		sbContext.textContent = state.contextTokens ? `ctx ${formatTokens(state.contextTokens)} · ${pct}%` : "ctx —";
		sbContext.title = state.contextTokens
			? `Context window ${Math.round(state.contextTokens).toLocaleString()} / ${CONTEXT_LIMIT.toLocaleString()} tokens (${pct}%)`
			: "Context usage appears after the first run.";
		sbMode.textContent = i18n(modeLabels[permissionMode.value]);
		renderSessionDiff();
		renderComposerUsage();
		markActiveProject();
	}

	function closeUsagePopover() {
		usagePopover?.remove();
		usagePopover = null;
		composerUsage?.setAttribute("aria-expanded", "false");
	}

	function renderCtxPopover(breakdown) {
		if (!ctxPopoverRowsEl || !ctxPopoverTotalEl) return;
		ctxPopoverRowsEl.replaceChildren();
		if (!breakdown) {
			ctxPopoverTotalEl.textContent = "Context usage appears after the first run.";
			return;
		}
		for (const row of ctxPopoverRows(breakdown)) {
			const line = document.createElement("div");
			line.className = "ctx-popover-row";
			const label = document.createElement("span");
			label.className = "ctx-popover-label";
			label.textContent = row.label;
			const barEl = document.createElement("span");
			barEl.className = "ctx-popover-bar";
			barEl.textContent = row.bar;
			const value = document.createElement("span");
			value.className = "ctx-popover-value";
			value.textContent = `${formatCtxTokens(row.tokens)} · ${row.pct}%`;
			line.append(label, barEl, value);
			ctxPopoverRowsEl.append(line);
		}
		const threshold = breakdown.threshold ?? CONTEXT_LIMIT;
		ctxPopoverTotalEl.textContent = `${formatCtxTokens(breakdown.total)} / ${formatCtxTokens(threshold)} tokens · ${breakdown.pct ?? 0}%`;
	}

	function setupCtxPopover() {
		if (!sbContext || !ctxPopover) return;
		let hideTimer = null;
		const show = () => {
			clearTimeout(hideTimer);
			ctxPopover.hidden = false;
		};
		const hide = () => {
			hideTimer = setTimeout(() => { ctxPopover.hidden = true; }, 150);
		};
		sbContext.addEventListener("pointerenter", async () => {
			show();
			const breakdown = localCtxBreakdown(getState(), CONTEXT_LIMIT);
			if (!ctxPopover.hidden) renderCtxPopover(breakdown);
		});
		sbContext.addEventListener("pointerleave", hide);
		ctxPopover.addEventListener("pointerenter", show);
		ctxPopover.addEventListener("pointerleave", hide);
	}

	// ---- Plugins, Providers, MCP ------------------------------------------
	async function loadPlugins() {
		const request = ++pluginRequest;
		const list = document.querySelector("#plugin-list");
		list.textContent = "Loading plugins…";
		try {
			const plugins = await invoke("configured_desktop_plugins");
			if (request !== pluginRequest) return;
			list.replaceChildren();
			if (!plugins.length) list.textContent = "No user-configured plugins.";
			for (const plugin of plugins) {
				const row = document.createElement("div");
				row.className = "settings-plugin";
				const name = document.createElement("span");
				name.textContent = plugin.name;
				const status = document.createElement("small");
				status.textContent = plugin.enabled ? "Enabled" : "Disabled";
				const toggle = document.createElement("button");
				toggle.type = "button";
				toggle.textContent = plugin.enabled ? "Disable" : "Enable";
				toggle.setAttribute("aria-label", `${plugin.enabled ? "Disable" : "Enable"} plugin ${plugin.name}`);
				toggle.addEventListener("click", async () => {
					toggle.disabled = true;
					try {
						await invoke("set_desktop_plugin_enabled", { index: plugin.index, expectedName: plugin.name, enabled: !plugin.enabled });
						await loadPlugins();
					} catch {
						status.textContent = "Could not update plugin; retry";
						toggle.disabled = false;
					}
				});
				row.append(name, status, toggle);
				list.append(row);
			}
		} catch {
			if (request === pluginRequest) list.textContent = "Could not read plugin settings.";
		}
	}

	function renderProviderStatus() {
		if (!providerList) return;
		providerList.replaceChildren();
		if (providerStatus.length === 0) {
			const p = document.createElement("p");
			p.className = "provider-empty";
			p.textContent = providerStatusError || "The CLI reported no providers.";
			providerList.append(p);
			return;
		}
		for (const provider of providerStatus) {
			const row = document.createElement("div");
			row.className = "provider-row";
			row.title = provider.baseUrl ? `${provider.label} — ${provider.baseUrl}` : provider.label;
			const head = document.createElement("div");
			head.className = "provider-head";
			const label = document.createElement("span");
			label.className = "provider-label";
			label.textContent = provider.label;
			const badge = document.createElement("span");
			const down = (providerDownUntil.get(provider.provider) ?? 0) > Date.now();
			const issue = provider.keySet && down ? providerIssue(providerLastError.get(provider.provider)) : null;
			badge.className = `provider-key ${provider.keySet && !issue ? "set" : "missing"}`;
			badge.textContent = i18n(issue ?? (provider.keySet ? "KEY SET" : "KEY MISSING"));
			if (issue) badge.title = "From the last run on this provider in this session.";
			head.append(label, badge);
			const meta = document.createElement("div");
			meta.className = "provider-meta";
			const env = document.createElement("span");
			env.className = "provider-env";
			env.textContent = provider.keyEnv;
			const actions = document.createElement("span");
			actions.className = "provider-actions";
			const count = document.createElement("span");
			count.className = "provider-count";
			count.textContent = i18n("{n} models", { n: provider.models.length });
			const toggleBtn = document.createElement("button");
			toggleBtn.type = "button";
			toggleBtn.className = "provider-set-btn";
			toggleBtn.textContent = provider.keySet ? "Update key" : "Set key";
			actions.append(count, toggleBtn);
			meta.append(env, actions);
			const form = document.createElement("form");
			form.className = "provider-key-form";
			form.hidden = true;
			const keyInput = document.createElement("input");
			keyInput.type = "password";
			keyInput.className = "provider-key-input";
			keyInput.placeholder = `Paste ${provider.keyEnv}...`;
			keyInput.autocomplete = "off";
			const saveBtn = document.createElement("button");
			saveBtn.type = "submit";
			saveBtn.className = "provider-save-btn";
			saveBtn.textContent = "Save";
			form.append(keyInput, saveBtn);
			toggleBtn.addEventListener("click", () => {
				form.hidden = !form.hidden;
				if (!form.hidden) keyInput.focus();
			});
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				const rawKey = keyInput.value.trim();
				if (!rawKey) return;
				saveBtn.disabled = true;
				try {
					await invoke("set_provider_key", { cwd: workspaceCwd(), provider: provider.provider, apiKey: rawKey });
					keyInput.value = "";
					form.hidden = true;
					showToast(`\u2713 Saved key for ${provider.label}`);
					await Promise.all([loadProviderStatus(), loadModelCatalog()]);
				} catch (error) {
					showToast(`Could not save key: ${error instanceof Error ? error.message : error}`);
				} finally {
					saveBtn.disabled = false;
				}
			});
			row.append(head, meta, form);
			providerList.append(row);
		}
	}

	async function loadProviderStatus() {
		try {
			const list = await invoke("provider_status", { cwd: workspaceCwd() });
			providerStatus = Array.isArray(list) ? list : [];
			providerStatusError = "";
		} catch (err) {
			providerStatus = [];
			providerStatusError = err instanceof Error ? err.message : String(err ?? "");
		}
		renderProviderStatus();
	}

	function renderMcpStatus() {
		if (!mcpList) return;
		mcpList.replaceChildren();
		if (mcpStatusError) {
			const p = document.createElement("p");
			p.className = "provider-empty";
			p.textContent = mcpStatusError;
			mcpList.append(p);
			return;
		}
		if (mcpStatus.length === 0) {
			const p = document.createElement("p");
			p.className = "provider-empty";
			p.textContent = "The CLI reported no configured MCP servers.";
			mcpList.append(p);
			return;
		}
		for (const server of mcpStatus) {
			const row = document.createElement("div");
			row.className = "mcp-row";
			const head = document.createElement("div");
			head.className = "provider-head";
			const name = document.createElement("span");
			name.className = "provider-label";
			name.textContent = server.name;
			const mode = document.createElement("span");
			mode.className = `mcp-mode ${server.lazy ? "lazy" : "eager"}`;
			mode.textContent = server.lazy ? "ON DEMAND" : "EAGER";
			head.append(name, mode);
			const meta = document.createElement("div");
			meta.className = "provider-meta";
			const access = document.createElement("span");
			access.className = "provider-env";
			access.textContent = server.readOnly ? "READ ONLY" : "MAY WRITE";
			const tools = document.createElement("span");
			tools.className = "provider-count";
			tools.textContent = server.toolAllowlistCount === null ? "all tools" : `${server.toolAllowlistCount} selected tools`;
			meta.append(access, tools);
			row.append(head, meta);
			mcpList.append(row);
		}
	}

	async function loadMcpStatus() {
		const request = ++mcpStatusRequest;
		try {
			const list = await invoke("mcp_status", { cwd: workspaceCwd() });
			if (request !== mcpStatusRequest) return;
			mcpStatus = Array.isArray(list) ? list : [];
			mcpStatusError = "";
		} catch (err) {
			if (request !== mcpStatusRequest) return;
			mcpStatus = [];
			const detail = err instanceof Error ? err.message : String(err ?? "");
			mcpStatusError = detail ? `Could not read configured MCP servers: ${detail}` : "Could not read configured MCP servers.";
		}
		renderMcpStatus();
	}

	// ---- Model Picker & Custom Menu ---------------------------------------
	function populateModelPicker() {
		modelPicker.replaceChildren();
		settingsModel.replaceChildren();
		for (const model of modelList) {
			if (!adultConsent && isUncensoredModel(model)) continue;
			const option = document.createElement("option");
			option.value = model;
			option.textContent = model;
			modelPicker.append(option);
			settingsModel.append(option.cloneNode(true));
		}
		const saved = prefs.get("model", defaultModel);
		if (!modelList.includes(saved)) {
			const extra = document.createElement("option");
			extra.value = saved;
			extra.textContent = `${saved} (current)`;
			modelPicker.prepend(extra);
			settingsModel.prepend(extra.cloneNode(true));
		}
		modelPicker.value = saved;
		settingsModel.value = saved;
		sessionModel.textContent = saved;
		renderStatusBar();
	}

	function populateOnboardingModel() {
		onboardingModel.replaceChildren();
		for (const model of modelList) {
			const option = document.createElement("option");
			option.value = model;
			option.textContent = model;
			onboardingModel.append(option);
		}
		onboardingModel.value = prefs.get("model", defaultModel);
	}

	function takeModelOverride(threadId) {
		const model = modelOverrides.get(threadId);
		modelOverrides.delete(threadId);
		return model;
	}

	function setModelOverride(threadId, model) {
		modelOverrides.set(threadId, model);
	}

	function threadModel(threadId) {
		const bot = threadBots.get(threadId);
		return (bot?.model && bot.model.trim()) || modelPicker.value;
	}

	function noteModelOutcome(model, errorText) {
		if (!model) return;
		const provider = providerOfModel(model);
		providerDownUntil = noteOutcome(providerDownUntil, provider, errorText);
		if (errorText === null) providerLastError.delete(provider);
		else if (providerIssue(errorText)) providerLastError.set(provider, errorText);
		renderProviderStatus();
	}

	function alternateModel(current) {
		return pickAlternate({
			current,
			candidates: [...recentModelsList(prefs), ...RECOMMENDED_MODELS, ...modelList],
			available: modelList,
			providerOf: providerOfModel,
			downUntil: providerDownUntil,
		});
	}

	async function loadModelCatalog() {
		try {
			const providers = await invoke("provider_status", { cwd: workspaceCwd() });
			const seen = new Set();
			const list = [];
			for (const provider of providers ?? []) {
				for (const model of provider.models ?? []) {
					if (typeof model === "string" && model && !seen.has(model)) {
						seen.add(model);
						list.push(model);
						modelProvider.set(model, provider.provider ?? provider.label ?? "");
					}
				}
			}
			if (!list.length) return;
			modelList = list;
			if (!list.includes(prefs.get("model", defaultModel))) {
				prefs.set("model", list.includes(defaultModel) ? defaultModel : list[0]);
			}
			populateModelPicker();
			populateOnboardingModel();
		} catch {}
	}

	function readModelLatency() {
		try {
			const value = JSON.parse(prefs.get("modelLatency", "{}"));
			return value && typeof value === "object" ? value : {};
		} catch {
			return {};
		}
	}

	function noteFirstReply(model, ms) {
		if (!model || !Number.isFinite(ms) || ms <= 0) return;
		const all = readModelLatency();
		all[model] = [...(Array.isArray(all[model]) ? all[model] : []), Math.round(ms)].slice(-5);
		prefs.set("modelLatency", JSON.stringify(all));
	}

	function typicalFirstReplyMs(model) {
		return typicalFirstReplyMsFromMap(readModelLatency(), model);
	}

	function onModelChange() {
		schedulePrewarm();
		prefs.set("model", modelPicker.value);
		settingsModel.value = modelPicker.value;
		sessionModel.textContent = modelPicker.value;
		renderStatusBar();
	}

	const modelMenu = document.createElement("div");
	modelMenu.className = "model-menu";
	modelMenu.hidden = true;
	const modelSearch = document.createElement("input");
	modelSearch.className = "model-search";
	modelSearch.type = "search";
	modelSearch.placeholder = "Search models";
	modelSearch.setAttribute("aria-label", "Search models");
	const modelListBox = document.createElement("div");
	modelListBox.className = "model-menu-list";
	modelMenu.append(modelSearch, modelListBox);
	document.body.append(modelMenu);

	function closeModelMenu() {
		modelMenu.hidden = true;
		retryAfterModelPick = null;
	}

	function pickModel(model) {
		const retry = retryAfterModelPick;
		retryAfterModelPick = null;
		prefs.set("recentModels", JSON.stringify([model, ...recentModelsList(prefs).filter((m) => m !== model)].slice(0, 3)));
		modelPicker.value = model;
		modelPicker.dispatchEvent(new Event("change", { bubbles: true }));
		closeModelMenu();
		retry?.(model);
	}

	function renderModelMenu() {
		const query = modelSearch.value.trim().toLowerCase();
		const known = new Set(modelList);
		const recent = recentModelsList(prefs).filter((m) => known.has(m) && !RECOMMENDED_MODELS.includes(m));
		const recommended = RECOMMENDED_MODELS.filter((m) => known.has(m));
		const entries = [];
		if (!query) {
			if (recommended.length) entries.push({ heading: "Recommended" }, ...recommended.map((model) => ({ model })));
			if (recent.length) entries.push({ heading: "Recent" }, ...recent.map((model) => ({ model })));
			if (recent.length || recommended.length) entries.push({ heading: "All models" });
		}
		for (const model of modelList) {
			if (!query && (recent.includes(model) || recommended.includes(model))) continue;
			if (!query || model.toLowerCase().includes(query)) entries.push({ model });
		}
		modelListBox.replaceChildren();
		if (!entries.some((entry) => entry.model)) {
			const empty = document.createElement("div");
			empty.className = "model-menu-empty";
			empty.textContent = "No matching models";
			modelListBox.append(empty);
			return;
		}
		for (const entry of entries) {
			if (entry.heading) {
				const heading = document.createElement("div");
				heading.className = "model-menu-heading";
				heading.textContent = entry.heading;
				modelListBox.append(heading);
				continue;
			}
			const button = document.createElement("button");
			button.type = "button";
			button.className = `model-menu-item${entry.model === modelPicker.value ? " active" : ""}`;
			button.dataset.model = entry.model;
			const name = document.createElement("span");
			name.className = "model-menu-name";
			name.textContent = entry.model;
			button.append(name);
			const speed = typicalFirstReplyMs(entry.model);
			if (speed !== null) {
				const tag = document.createElement("span");
				tag.className = "model-menu-speed";
				tag.textContent = `~${speed < 10_000 ? (speed / 1000).toFixed(1) : Math.round(speed / 1000)}s`;
				tag.title = i18n("Typical time to the first reply here (last runs)");
				button.append(tag);
			}
			button.addEventListener("click", () => pickModel(entry.model));
			modelListBox.append(button);
		}
	}

	function openModelMenu(onPick = null) {
		const rect = modelPicker.getBoundingClientRect();
		modelSearch.value = "";
		renderModelMenu();
		modelMenu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 328))}px`;
		modelMenu.style.bottom = `${window.innerHeight - rect.top + 8}px`;
		modelMenu.hidden = false;
		retryAfterModelPick = onPick;
		modelSearch.focus();
	}

	// ---- Theme, Engine label, Language, Adult consent ---------------------
	function applyTheme(theme) {
		document.documentElement.dataset.theme = theme;
		document.body.dataset.theme = theme;
		prefs.set("theme", theme);
	}

	async function refreshEngineLabel() {
		try {
			const path = await invoke("engine_path");
			binLabel.textContent = engineLabel(path, i18n);
			binLabel.title = path;
		} catch {
			binLabel.textContent = "nakata (PATH)";
		}
	}

	async function onBinChange() {
		const path = settingsBin.value.trim();
		try {
			await invoke("set_svelka_bin", { path });
			await refreshEngineLabel();
		} catch (error) {
			binLabel.textContent = error instanceof Error ? error.message : String(error);
		}
	}

	function applyLanguage(pref) {
		deps.setLanguage(deps.resolveLanguage(pref, navigator.language));
		deps.applyI18n();
		if (settingsLanguage) settingsLanguage.value = pref;
		renderSessions();
		renderStatusBar();
		renderConversation({ keepPosition: true });
		renderArtifacts();
		renderProviderStatus();
		if (getAskState()) renderAsk();
		updateBotChip();
		setTitle(rawTitle());
		updateSignatureAccess();
		void refreshEngineLabel();
	}

	function setAdultUi(on) {
		adultConsent = on;
		if (settingsAdult) settingsAdult.value = on ? "on" : "off";
		populateModelPicker();
	}

	// ---- Account menu, Usage block, Auth ----------------------------------
	function buildUsageBlock() {
		const box = document.createElement("div");
		box.className = "account-usage";
		const row = (label) => {
			const r = document.createElement("div");
			r.className = "account-usage-row";
			const k = document.createElement("span");
			k.className = "account-usage-key";
			k.textContent = label;
			const v = document.createElement("span");
			v.className = "account-usage-val";
			v.textContent = "…";
			r.append(k, v);
			box.append(r);
			return v;
		};
		const sessionVal = row("This session");
		const monthVal = row("Last 30 days");
		const weekVal = row("Last 7 days");
		const creditsVal = row("Image credits");
		void (async () => {
			try {
				const activeThreadId = getActiveThreadId();
				const u = await invoke("session_usage", {
					cwd: workspaceCwd(),
					sessionId: activeThreadId ? runnerById(activeThreadId)?.sessionId ?? null : null,
				});
				const tokens = (u.input ?? 0) + (u.output ?? 0);
				sessionVal.textContent = u.turns ? `${formatTokens(tokens)} · ${usageMoney(u.costUsd)}` : "no runs yet";
				monthVal.textContent = usageMoney(u.last30Usd);
				weekVal.textContent = usageMoney(u.last7Usd);
			} catch {
				sessionVal.textContent = monthVal.textContent = weekVal.textContent = "unavailable";
			}
		})();
		void (async () => {
			try {
				const c = await invoke("image_credits", { cwd: workspaceCwd() });
				if (!c.available) {
					creditsVal.textContent = "needs /activate";
				} else if (c.creditsRemaining === "unlimited") {
					creditsVal.textContent = "unlimited";
				} else {
					const n = Number(c.creditsRemaining) || 0;
					const imgs = Number(c.images);
					creditsVal.textContent = Number.isFinite(imgs) ? `${n.toLocaleString()} (~${imgs} images)` : n.toLocaleString();
				}
			} catch {
				creditsVal.textContent = "unavailable";
			}
		})();
		return box;
	}

	function updateAccountIdentity(info = lastAccountInfo) {
		const identity = accountIdentity(info ?? {}, prefs.get("displayName", ""));
		accountLabel.textContent = identity.label;
		accountLabel2.textContent = identity.label;
		document.querySelector(".sidebar-foot")?.setAttribute("data-initial", identity.initial);
	}

	async function showAccountInfo() {
		try {
			const info = await invoke("account_info", { cwd: workspaceCwd() });
			if (!info?.authenticated) return;
			lastAccountInfo = info;
			updateAccountIdentity(info);
			const plan = document.querySelector("#account-plan");
			if (plan && info.plan) {
				const label = info.plan.charAt(0).toUpperCase() + info.plan.slice(1);
				plan.textContent = info.entitled === false ? `${label} · inactive` : label;
			}
		} catch {
			updateAccountIdentity();
		}
	}

	function closeAccountMenu() {
		accountMenu?.remove();
		accountMenu = null;
	}

	async function refreshAuth(force = false) {
		const now = Date.now();
		if (!force && now - authCheckedAt < 5000) return;
		authCheckedAt = now;
		try {
			const auth = await invoke("auth_status", { cwd: workspaceCwd() });
			const label = auth.signedIn ? (auth.expired ? "Session expired — /login" : "Signed in") : "Signed out";
			accountLabel.textContent = label;
			accountLabel2.textContent = label;
			if (auth.signedIn && !auth.expired) {
				updateAccountIdentity();
				void showAccountInfo();
			} else {
				document.querySelector(".sidebar-foot")?.setAttribute("data-initial", "👤");
			}
		} catch {}
	}

	// ---- Wiring -----------------------------------------------------------
	composerUsage?.addEventListener("click", (event) => {
		event.stopPropagation();
		if (usagePopover) return closeUsagePopover();
		const pop = document.createElement("div");
		pop.className = "usage-popover";
		pop.setAttribute("role", "dialog");
		pop.setAttribute("aria-label", "Usage");
		const head = document.createElement("div");
		head.className = "usage-popover-head";
		head.textContent = composerUsage.title;
		pop.append(head, buildUsageBlock());
		document.body.append(pop);
		const rect = composerUsage.getBoundingClientRect();
		pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8))}px`;
		pop.style.bottom = `${window.innerHeight - rect.top + 8}px`;
		usagePopover = pop;
		composerUsage.setAttribute("aria-expanded", "true");
	});
	document.addEventListener("click", (event) => {
		if (usagePopover && !usagePopover.contains(event.target)) closeUsagePopover();
	});
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeUsagePopover();
	});

	for (const button of settingsPageButtons) {
		button.addEventListener("click", () => {
			const page = button.dataset.settingsPage;
			for (const tab of settingsPageButtons) tab.setAttribute("aria-pressed", String(tab === button));
			for (const section of settingsDialog.querySelectorAll("[data-settings-section]")) {
				section.hidden = section.dataset.settingsSection !== page;
			}
			if (page === "providers") void loadProviderStatus();
			if (page === "plugins") {
				void loadPlugins();
				void loadMcpStatus();
			}
		});
	}
	document.querySelector("#plugins-refresh")?.addEventListener("click", () => void loadPlugins());
	document.querySelector("#settings-close")?.addEventListener("click", () => settingsDialog.close());
	settingsDialog.addEventListener("cancel", (event) => {
		const overlay = document.querySelector("#adult-overlay");
		if (!overlay.hidden) {
			event.preventDefault();
			document.querySelector("#adult-cancel").click();
			document.querySelector("#settings-adult").focus();
		}
	});
	providersRefresh?.addEventListener("click", () => void loadProviderStatus());
	mcpRefresh?.addEventListener("click", () => void loadMcpStatus());

	modelPicker.addEventListener("mousedown", (event) => {
		event.preventDefault();
		if (modelMenu.hidden) openModelMenu();
		else closeModelMenu();
	});
	modelPicker.addEventListener("keydown", (event) => {
		if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
			event.preventDefault();
			openModelMenu();
		}
	});
	modelSearch.addEventListener("input", renderModelMenu);
	modelSearch.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeModelMenu();
		if (event.key === "Enter") {
			const first = modelListBox.querySelector(".model-menu-item");
			if (first) first.click();
		}
	});
	document.addEventListener("mousedown", (event) => {
		if (!modelMenu.hidden && !modelMenu.contains(event.target) && event.target !== modelPicker) closeModelMenu();
	});
	modelPicker.addEventListener("change", onModelChange);
	settingsModel.addEventListener("change", () => {
		modelPicker.value = settingsModel.value;
		onModelChange();
	});
	settingsTheme.addEventListener("change", () => applyTheme(settingsTheme.value));
	settingsBin.addEventListener("change", () => void onBinChange());

	void invoke("adult_consent_status").then((on) => setAdultUi(on === true)).catch(() => {});
	settingsAdult?.addEventListener("change", async () => {
		if (settingsAdult.value === "on" && !adultConsent) {
			adultAgree.checked = false;
			adultAccept.disabled = true;
			adultOverlay.hidden = false;
			adultAgree.focus();
			return;
		}
		if (settingsAdult.value === "off" && adultConsent) {
			try {
				await invoke("set_adult_consent", { on: false });
				setAdultUi(false);
				showToast(i18n("Uncensored mode is off"), true);
			} catch {
				settingsAdult.value = "on";
			}
		}
	});
	adultAgree?.addEventListener("change", () => {
		adultAccept.disabled = !adultAgree.checked;
	});
	document.querySelector("#adult-cancel")?.addEventListener("click", () => {
		adultOverlay.hidden = true;
		settingsAdult.value = adultConsent ? "on" : "off";
	});
	adultAccept?.addEventListener("click", async () => {
		if (!adultAgree.checked) return;
		try {
			await invoke("set_adult_consent", { on: true });
			adultOverlay.hidden = true;
			setAdultUi(true);
			showToast(i18n("Uncensored mode is on: uncensored models are in the model menu"), true);
		} catch (error) {
			pushStatus(`${error}`, "error");
		}
	});
	settingsLanguage?.addEventListener("change", () => {
		prefs.set("uiLang", settingsLanguage.value);
		applyLanguage(settingsLanguage.value);
	});

	accountFoot?.addEventListener("click", (event) => {
		if (!document.documentElement.classList.contains("minimal")) return;
		event.stopPropagation();
		if (accountMenu) return closeAccountMenu();
		const signedIn = accountLabel.textContent !== "Signed out";
		const menu = document.createElement("div");
		menu.className = "account-menu";
		menu.setAttribute("role", "menu");
		const head = document.createElement("div");
		head.className = "account-menu-head";
		const plan = document.querySelector("#account-plan")?.textContent;
		head.textContent = plan ? `${accountLabel.textContent} · ${plan}` : accountLabel.textContent;
		menu.append(head);
		if (signedIn) menu.append(buildUsageBlock());
		const add = (label, run, danger = false) => {
			const row = document.createElement("button");
			row.type = "button";
			row.className = `account-menu-item${danger ? " danger" : ""}`;
			row.setAttribute("role", "menuitem");
			row.textContent = label;
			row.addEventListener("click", (e) => {
				e.stopPropagation();
				closeAccountMenu();
				run();
			});
			menu.append(row);
		};
		add("Settings", () => document.querySelector('.nav-btn[data-view="settings"]')?.click());
		if (signedIn) add(i18n("Pair mobile device…"), () => { void showMobileAgentPairCode(); });
		if (!signedIn || accountLabel.textContent.includes("/login")) {
			add("Sign in", () => {
				document.querySelector('.nav-btn[data-view="sessions"]')?.click();
				void runPrompt("/login");
			});
		}
		if (signedIn) {
			const row = document.createElement("button");
			row.type = "button";
			row.className = "account-menu-item";
			row.setAttribute("role", "menuitem");
			row.textContent = "Display name…";
			row.addEventListener("click", (ev) => {
				ev.stopPropagation();
				const editor = document.createElement("form");
				editor.className = "account-name-editor";
				editor.addEventListener("click", (e) => e.stopPropagation());
				const label = document.createElement("label");
				label.textContent = "Display name";
				const nameInput = document.createElement("input");
				nameInput.className = "account-name-input";
				nameInput.type = "text";
				nameInput.maxLength = 80;
				nameInput.placeholder = "Your name";
				nameInput.value = prefs.get("displayName", "") || "";
				label.append(nameInput);
				const actions = document.createElement("div");
				actions.className = "account-name-actions";
				const cancel = document.createElement("button");
				cancel.type = "button";
				cancel.textContent = "Cancel";
				cancel.addEventListener("click", closeAccountMenu);
				const save = document.createElement("button");
				save.type = "submit";
				save.textContent = "Save";
				actions.append(cancel, save);
				editor.append(label, actions);
				editor.addEventListener("submit", (e) => {
					e.preventDefault();
					prefs.set("displayName", nameInput.value.trim());
					updateAccountIdentity();
					closeAccountMenu();
				});
				menu.replaceChildren(editor);
				nameInput.focus();
			});
			menu.append(row);
			add(
				"Log out",
				async () => {
					if (!(await appConfirm("Log out of this device?", { okLabel: "Log out", danger: true }))) return;
					try {
						await invoke("auth_logout", { cwd: workspaceCwd() });
						accountLabel.textContent = "Signed out";
						accountLabel2.textContent = "Signed out";
						document.querySelector(".sidebar-foot")?.setAttribute("data-initial", "👤");
						lastAccountInfo = null;
						const planEl = document.querySelector("#account-plan");
						if (planEl) planEl.textContent = "";
					} catch (error) {
						window.alert(`Log out failed: ${error instanceof Error ? error.message : error}`);
					}
				},
				true,
			);
		}
		document.body.append(menu);
		const rect = accountFoot.getBoundingClientRect();
		menu.style.left = `${rect.left + 8}px`;
		menu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
		accountMenu = menu;
	});
	document.addEventListener("click", closeAccountMenu);
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeAccountMenu();
	});
	document.querySelector("#settings-pair-mobile")?.addEventListener("click", () => void showMobileAgentPairCode());
	window.addEventListener("focus", () => void refreshAuth());

	return {
		getModelList: () => modelList,
		setRunState,
		renderStatusBar,
		renderComposerUsage,
		renderSessionDiff,
		setupCtxPopover,
		renderProviderStatus,
		populateModelPicker,
		populateOnboardingModel,
		takeModelOverride,
		setModelOverride,
		threadModel,
		noteModelOutcome,
		alternateModel,
		loadModelCatalog,
		openModelMenu,
		pickModel,
		onModelChange,
		firstReplyClock,
		noteFirstReply,
		applyTheme,
		refreshEngineLabel,
		applyLanguage,
		refreshAuth,
		getAccountLabelText: () => accountLabel.textContent,
		buildModelPaletteCommands: () => modelList.map((model) => ({
			id: `model-${model}`,
			title: `Model: ${model}`,
			hint: "switch the composer model",
			run: () => {
				modelPicker.value = model;
				settingsModel.value = model;
				onModelChange();
			},
		})),
	};
}
