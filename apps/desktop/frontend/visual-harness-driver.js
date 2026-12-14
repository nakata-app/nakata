const params = new URLSearchParams(location.search);
const scenario = params.get("visual");
const theme = params.get("theme");
const report = document.createElement("pre");
report.id = "visual-harness-report";
report.style.display = "none";
document.body.append(report);

try {
	if (!["current", "home", "guided", "swarm"].includes(scenario) || !["dark", "light"].includes(theme)) {
		throw Error("Unknown visual scenario or theme");
	}
	await new Promise((resolve) => setTimeout(resolve, 350));
	const get = (selector) => {
		const node = document.querySelector(selector);
		if (!node) throw Error(`Missing ${selector}`);
		return node;
	};
	get("#onboarding-start").click();
	await new Promise((resolve) => setTimeout(resolve, 100));
	const themeSelect = get("#settings-theme");
	themeSelect.value = theme;
	themeSelect.dispatchEvent(new Event("change", { bubbles: true }));
	const interfaceSelect = get("#settings-interface");
	interfaceSelect.value = scenario === "current" ? "current" : "signature";
	interfaceSelect.dispatchEvent(new Event("change", { bubbles: true }));
	if (scenario === "guided" || scenario === "swarm") {
		get('.rail-tab[data-rail-tab="multi"]').click();
		await new Promise((resolve) => setTimeout(resolve, 100));
		if (scenario === "guided") {
			get("#guided-mode").click();
		} else {
			get("#swarm-builder-enabled").checked = false;
			get("#swarm-mission").value = "Synthetic layout review. No agent is connected.";
			get("#swarm-start").click();
			for (let attempt = 0; attempt < 20 && !get("#swarm-mnemonics-status").textContent.includes("offline"); attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			get("#swarm-pause").click();
		}
		await new Promise((resolve) => setTimeout(resolve, 120));
		get("#right-rail").scrollTop = 0;
	}
	await document.fonts.ready;
	const label = document.createElement("div");
	label.id = "visual-harness-label";
	label.textContent = `SYNTHETIC FIXTURE · ${scenario === "home" ? "SIGNATURE HOME" : scenario.toUpperCase()} · ${theme.toUpperCase()} · NO LIVE AGENTS`;
	label.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:8px 11px;border:1px solid #777;background:#111;color:#fff;font:600 11px/1.3 system-ui,sans-serif;letter-spacing:.06em;pointer-events:none";
	document.body.append(label);
	const stable = document.createElement("style");
	stable.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
	document.head.append(stable);
	const result = {
		scenario,
		viewport: [innerWidth, innerHeight],
		theme: document.body.dataset.theme,
		interface: document.documentElement.dataset.interface,
		minimal: document.documentElement.classList.contains("minimal"),
		guidedVisible: !get("#multi-guided").hidden,
		swarmVisible: !get("#swarm-view").hidden,
		agents: document.querySelectorAll("#swarm-node-layer .swarm-sig-agent").length,
		swarmStatus: get("#swarm-status").textContent,
		mnemonics: get("#swarm-mnemonics-status").textContent,
		account: get("#account-label").textContent,
		accentColor: scenario === "home" ? getComputedStyle(get("#send-button")).backgroundColor : scenario === "guided" ? getComputedStyle(get(".multi-title-row h1 span")).color : scenario === "swarm" ? getComputedStyle(get(".swarm-heading h1 span")).color : null,
		label: label.textContent,
	};
	const withinFrame = (selector) => {
		const box = get(selector).getBoundingClientRect();
		return box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight;
	};
	if (result.theme !== theme || result.interface !== (scenario === "current" ? "current" : "signature") || !result.minimal) {
		throw Error(`Theme or interface mismatch: ${JSON.stringify(result)}`);
	}
	if (result.account !== "Signed out") throw Error(`Visual fixture claims a live account: ${result.account}`);
	if (scenario === "home" && (document.body.classList.contains("multi-max") || !get("#multi-pane").hidden || !withinFrame("#send-button"))) {
		throw Error("Signature home workspace is not visible");
	}
	if (scenario === "guided" && (!result.guidedVisible || result.swarmVisible)) {
		throw Error("Guided Review is not visible");
	}
	if (scenario === "guided" && !withinFrame(".multi-verify-card")) {
		const box = get(".multi-verify-card").getBoundingClientRect();
		throw Error(`Guided verification gate falls outside the screenshot: top=${box.top}, bottom=${box.bottom}, height=${innerHeight}`);
	}
	if (scenario === "swarm" && (!result.swarmVisible || result.agents !== 3 || result.swarmStatus !== "PAUSED" || result.mnemonics !== "Mnemonics · offline")) {
		throw Error(`Swarm fixture is not safely paused: ${JSON.stringify(result)}`);
	}
	if (scenario === "swarm" && (!withinFrame(".swarm-sig-gate") || [...document.querySelectorAll(".swarm-sig-agent")].some((node) => !withinFrame(`.swarm-sig-agent[data-agent-id="${node.dataset.agentId}"]`)))) {
		throw Error("Swarm agent cards or verification gate fall outside the screenshot");
	}
	if (result.accentColor) {
		const channels = result.accentColor.match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
		if (channels.length !== 3 || Math.max(...channels) - Math.min(...channels) > 18) {
			throw Error(`Signature accent is not neutral: ${result.accentColor}`);
		}
	}
	if (window.__HARNESS__.calls.some(({ command }) => command === "run_svelka" || command.startsWith("swarm_web_"))) {
		throw Error("Visual fixture attempted a runtime or WEB bridge call");
	}
	report.textContent = JSON.stringify({ ok: true, ...result });
} catch (error) {
	report.textContent = JSON.stringify({ ok: false, scenario, theme, error: String(error?.stack ?? error) });
}
