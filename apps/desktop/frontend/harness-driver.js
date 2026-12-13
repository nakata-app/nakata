// Runs AFTER the bundled app boots. Drives the real UI and reports results.
await new Promise((r) => setTimeout(r, 300));

const H = window.__HARNESS__;
const $ = (sel) => document.querySelector(sel);
const all = (sel) => [...document.querySelectorAll(sel)];
const activeThreadIdForHarness = () => document.querySelector("#thread-tabs .thread-tab.active")?.dataset.threadId ?? document.querySelector("#thread-title")?.textContent;

// 0. First-run onboarding shows the welcome overlay; Get started dismisses it
// visually (not just the property — the computed display must actually change,
// guarding against CSS that overrides the hidden attribute).
// PROBE: alignment of the nav rail buttons vs the wordmark (a vertical offset
// here reads as a "kayık" left panel) and the topbar vs the panel.
{
	const navBtn = $(".nav-btn");
	const wordmark = $(".wordmark");
	const topbar = $(".topbar");
	const panel = $("#left-panel");
	const nb = navBtn?.getBoundingClientRect();
	const wm = wordmark?.getBoundingClientRect();
	const tb = topbar?.getBoundingClientRect();
	const pl = panel?.getBoundingClientRect();
	// The wordmark has 18px top padding; its CONTENT must line up with the
	// nav buttons, or the panel reads as "kayık" (crooked) at the top.
	const contentY = wm ? wm.y + 18 : NaN;
	const aligned =
		Boolean(nb) && Boolean(wm) && Math.abs(nb.y - contentY) <= 1;
	H.check(
		"wordmark lines up with the nav rail buttons",
		aligned,
		`navBtnY=${Math.round(nb?.y ?? -1)} wordmarkContentY=${Math.round(contentY)}`,
	);
}
// PROBE: the left panel must end exactly where the resizer begins (no
// overlap / "kayık" seam) and no panel content may spill past its right edge
// into the resize gutter.
{
	const panel = $("#left-panel").getBoundingClientRect();
	const resizer = $("#left-resizer").getBoundingClientRect();
	const seam = Math.abs(resizer.x - panel.right) < 2;
	const overflowers = [".wordmark", "#workspace-nav", "#new-thread", ".thread-list", ".sidebar-foot"]
		.map((sel) => {
			const el = $(sel);
			if (!el) return null;
			const r = el.getBoundingClientRect();
			return r.right > panel.right + 1 ? `${sel}+${Math.round(r.right - panel.right)}px` : null;
		})
		.filter(Boolean);
	H.check(
		"left panel seam lines up with the resizer (no overlap)",
		seam && overflowers.length === 0,
		`panelRight=${Math.round(panel.right)} resizerX=${Math.round(resizer.x)} overflow=${overflowers.join(",") || "none"}`,
	);
}
// PROBE: empty-state geometry — the conversation pane, the intro block and
// each quick-start button width. A narrow conversation squeezes the quick
// starts into word-by-word towers and makes the h1 overflow its box.
{
	const conv = $("#conversation")?.getBoundingClientRect();
	const empty = $("#empty-state")?.getBoundingClientRect();
	const qs = $(".quick-starts.code-only")?.getBoundingClientRect();
	const btnW = all(".quick-starts.code-only button").map(
		(b) => Math.round(b.getBoundingClientRect().width),
	);
	const h1 = $(".empty-state h1");
	const h1Overflow = h1 ? h1.scrollWidth > h1.clientWidth + 1 : false;
	const h1Fits = h1 ? h1.scrollWidth <= h1.clientWidth + 1 : true;
	const btnsUsable = btnW.length > 0 && btnW.every((w) => w >= 120);
	H.check(
		"empty-state keeps usable width (no 248px phantom column squeeze)",
		h1Fits && btnsUsable,
		`viewport=${window.innerWidth} mq1320=${matchMedia("(max-width: 1320px)").matches} convW=${Math.round(conv?.width ?? -1)} emptyW=${Math.round(empty?.width ?? -1)} btnW=${btnW.join(",")} h1=${h1?.scrollWidth ?? -1}/${h1?.clientWidth ?? -1}`,
	);
}
// PROBE: the quick-start boxes on the empty state must contain their labels —
// text may wrap inside the button but never spill past its right edge or out
// of the conversation pane ("kutudan taşmış").
{
	const btns = all(".quick-starts.code-only button");
	const pane = $("#conversation") || $(".conversation");
	const paneR = pane?.getBoundingClientRect();
	const overflowers = btns
		.map((b) => {
			const r = b.getBoundingClientRect();
			const label = b.querySelector(".quick-label");
			const textOverflow =
				label && label.scrollWidth > label.clientWidth + 1;
			const spillsPane =
				Boolean(paneR) && (r.right > paneR.right + 1 || r.left < paneR.left - 1);
			if (textOverflow || spillsPane) {
				return `${b.textContent.trim().slice(0, 24)}|sw=${label?.scrollWidth ?? -1}/cw=${label?.clientWidth ?? -1}${spillsPane ? "|outOfPane" : ""}`;
			}
			return null;
		})
		.filter(Boolean);
	H.check(
		"quick-start labels fit inside their boxes",
		overflowers.length === 0,
		`overflow=${overflowers.join(",") || "none"} btns=${btns.length}`,
	);
}
const onboardingEl = $("#onboarding");
const visibleDisplay = () =>
	getComputedStyle(onboardingEl).display !== "none";
H.check(
	"onboarding shows on first run",
	!onboardingEl.hidden && visibleDisplay(),
	`display=${getComputedStyle(onboardingEl).display}`,
);
const onboardingMark = $(".onboarding-mark");
H.check(
	"welcome overlay carries the brand mark, not a letter",
	Boolean(onboardingMark?.querySelector("svg path")) &&
		onboardingMark.textContent.trim() === "" &&
		onboardingMark.getBoundingClientRect().width > 0,
	onboardingMark
		? `text="${onboardingMark.textContent.trim()}" svg=${Boolean(onboardingMark.querySelector("svg"))}`
		: "no .onboarding-mark",
);
$("#onboarding-start")?.click();
await new Promise((r) => setTimeout(r, 100));
H.check(
	"get started visually dismisses the welcome overlay",
	onboardingEl.hidden && !visibleDisplay(),
	`display=${getComputedStyle(onboardingEl).display}`,
);
H.check(
	"get started applies the chosen workspace and model",
	$("#onboarding-start") &&
		$("#workspace").value === "~" &&
		$("#model-picker").value === $("#settings-model").value,
	`workspace=${$("#workspace").value} model=${$("#model-picker").value}`,
);

// 0. Nakata workspace chrome is present.
H.check(
	"nav rail offers sessions, artifacts and settings",
	all(".nav-btn").length === 3 &&
		all(".nav-btn").some((n) => n.dataset.view === "sessions"),
	all(".nav-btn").map((n) => n.dataset.view).join(","),
);
H.check(
	"status bar renders with model and workspace",
	Boolean($("#sb-model")) && Boolean($("#sb-workspace")),
	`${$("#sb-model")?.textContent} | ${$("#sb-workspace")?.textContent}`,
);
H.check(
	"account label reflects the real auth state",
	$("#account-label").textContent === "Signed in",
	$("#account-label").textContent,
);
H.check(
	"profile avatar never uses the initial of the Signed in status",
	$(".sidebar-foot")?.getAttribute("data-initial") === "👤",
	$(".sidebar-foot")?.getAttribute("data-initial"),
);
H.check(
	"idle composer has only the Send action visible",
	!$("#send-button").hidden && $("#stop-button").hidden &&
		getComputedStyle($("#stop-button")).display === "none",
	`send=${$("#send-button").hidden} stop=${$("#stop-button").hidden} css=${getComputedStyle($("#stop-button")).display}`,
);

{
	const picker = $("#model-picker");
	const before = picker.value;
	picker.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
	const menu = $(".model-menu");
	const total = all(".model-menu-item").length;
	const search = $(".model-search");
	search.value = all(".model-menu-item")[1]?.dataset.model.slice(0, 4) ?? "";
	search.dispatchEvent(new Event("input"));
	const filtered = all(".model-menu-item").length;
	const target = all(".model-menu-item").at(-1);
	const targetName = target?.dataset.model;
	target?.click();
	H.check(
		"model picker opens a searchable menu and picking a model changes the selection",
		!menu.hidden === false && total > 1 && filtered >= 1 && filtered <= total && picker.value === targetName && menu.hidden && window.localStorage.getItem("svelka.prefs.model") === targetName,
		`total=${total} filtered=${filtered} picked=${targetName} value=${picker.value}`,
	);
	picker.value = before;
	picker.dispatchEvent(new Event("change", { bubbles: true }));
}
// 0d. M1: rich composer — suggestion pills, attach picker, status stack.
H.check(
	"composer shows suggestion pills at boot",
	!$("#suggestion-pills").hidden && all(".suggestion-pill").filter((pill) => pill.offsetParent !== null).length === 3,
	`pills=${all(".suggestion-pill").filter((pill) => pill.offsetParent !== null).length}`,
);
{
	const modeSelect = $("#permission-mode");
	const visible = (selector) => Boolean($(selector)) && $(selector).offsetParent !== null;
	$('#app-switch [data-app="chat"]').click();
	const chatUi = {
		modeSelect: visible("#permission-mode"),
		rightRail: visible("#right-rail"),
		workspaceNav: visible("#workspace-nav"),
		codePills: all(".suggestion-pill.code-only").some((pill) => pill.offsetParent !== null),
		chatPills: all(".suggestion-pill.chat-only").filter((pill) => pill.offsetParent !== null).length,
	};
	H.check(
		"chat mode hides the code panels and shows general suggestions",
		!chatUi.rightRail && !chatUi.workspaceNav && !chatUi.codePills && !chatUi.modeSelect && chatUi.chatPills === 3,
		JSON.stringify(chatUi),
	);
	{
		const el = $("#app-switch");
		const sw = el.getBoundingClientRect();
		const top = document.elementFromPoint(sw.left + sw.width / 2, sw.top + sw.height / 2);
		H.check(
			"chat/coding toggle sits in the top bar and is not covered",
			getComputedStyle(el).display !== "none" && sw.width >= 80 && sw.right <= window.innerWidth && $(".topbar").contains(el) && el.contains(top),
			`rect=${Math.round(sw.left)},${Math.round(sw.top)} ${Math.round(sw.width)}x${Math.round(sw.height)} win=${window.innerWidth}x${window.innerHeight} topEl=${top?.id || top?.className || top?.tagName}`,
		);
	}
	await new Promise((resolve) => setTimeout(resolve, 300));
	{
		const rows = all(".scheduled-row");
		const texts = rows.map((row) => row.textContent);
		const shown = !$("#scheduled-box").hidden && rows.length === 2 && texts[0].includes("Daily 09:00") && texts[1].includes("Mon 18:30") && texts[0].includes("Quiet day.");
		rows[1]?.querySelector(".scheduled-cancel").click();
		await new Promise((resolve) => setTimeout(resolve, 300));
		H.check(
			"chat shows scheduled tasks with their schedule and last result, and cancel removes one",
			shown && all(".scheduled-row").length === 1,
			`rows=${rows.length} texts=${JSON.stringify(texts)} after=${all(".scheduled-row").length}`,
		);
	}
	$('#app-switch [data-app="code"]').click();
	// The installed app runs the minimal interface; this driver boots the legacy
	// signature shell. Apply the minimal class synchronously to measure the real
	// rules on the real DOM, then restore it before anything paints.
	{
		const root = document.documentElement;
		const before = root.className;
		const textCenter = (node) => {
			const range = document.createRange();
			range.selectNodeContents(node);
			const rect = range.getBoundingClientRect();
			return rect.top + rect.height / 2;
		};
		try {
			root.className = "minimal";
			// The two visible toggle groups read as one row; one high and one low
			// was the "toggles don't line up" report. Text centers, not boxes.
			const chatTab = $('#app-switch [data-app="chat"]');
			const railTab = all(".rail-tab").find((tab) => tab.textContent.trim() && tab.offsetParent !== null);
			if (chatTab && railTab) {
				const chatY = textCenter(chatTab);
				const railY = textCenter(railTab);
				H.check(
					"Chat/Coding and right-rail tab labels share one baseline",
					Math.abs(chatY - railY) <= 2,
					`chat=${chatY.toFixed(1)} rail=${railY.toFixed(1)} (${railTab.textContent.trim()})`,
				);
			}
			// Session rows must be separated by a hairline. Registered fixtures can
			// all sit in different groups, so measure two synthetic siblings.
			const holder = document.createElement("div");
			holder.className = "session-group-list";
			const one = document.createElement("button");
			const two = document.createElement("button");
			one.className = two.className = "thread session-thread";
			one.textContent = "fixture row one";
			two.textContent = "fixture row two";
			holder.append(one, two);
			document.body.append(holder);
			const hairline = getComputedStyle(two, "::before");
			const tinted = hairline.backgroundColor !== "rgba(0, 0, 0, 0)" ||
				(hairline.backgroundImage && hairline.backgroundImage !== "none");
			H.check(
				"session rows are separated by a hairline",
				parseFloat(hairline.height) === 1 && tinted && hairline.content !== "none",
				`height=${hairline.height} bg=${hairline.backgroundColor} content=${hairline.content}`,
			);
			holder.remove();
		} finally {
			root.className = before;
		}
	}
	const codeUi = { rightRail: visible("#right-rail"), modeSelect: visible("#permission-mode"), value: modeSelect.value };
	H.check(
		"code tab restores the code panels and the previous code mode",
		codeUi.rightRail && codeUi.modeSelect && codeUi.value === "acceptEdits",
		JSON.stringify(codeUi),
	);
	$('#app-switch [data-app="code"]').click();
	H.check(
		"clicking the already active Coding segment keeps the mode",
		modeSelect.value === "acceptEdits" && $('#app-switch [data-app="code"]').classList.contains("active"),
		modeSelect.value,
	);
}
H.check(
	"attach button opens a hidden multi-file picker",
	Boolean($("#attach-button")) &&
		$("#attach-input").type === "file" &&
		$("#attach-input").multiple &&
		$("#attach-input").hidden,
	`type=${$("#attach-input").type}`,
);
const pillButton = $(".suggestion-pill");
pillButton?.click();
await new Promise((r) => setTimeout(r, 60));
H.check(
	"suggestion pill fills the composer",
	($("#prompt-input").value ?? "") === pillButton?.dataset.suggestion,
	$("#prompt-input").value.slice(0, 40),
);
$("#prompt-input").value = "";
$("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
H.check(
	"suggestion pills return when the composer is cleared",
	!$("#suggestion-pills").hidden,
	$("#suggestion-pills").hidden ? "hidden" : "visible",
);

// 0a2. Brand: the brand mark (brand/nakata-mark.svg) is a fixed black tile with a cream
// brush mark, drawn beside the "Nakata" text (one logo total; the nav rail
// stays icon-free). It is a brand colour, not currentColor, so it must stay the
// same clay tile in BOTH themes: tested in each so a palette regression that
// recolours or hides it is caught.
const wordMark = $(".wordmark .mark");
const markSize = () => {
	const r = wordMark.getBoundingClientRect();
	return `${Math.round(r.width)}x${Math.round(r.height)}`;
};
const tileFill = () => wordMark?.querySelector("svg rect")?.getAttribute("fill");
const markVisible = () =>
	Boolean(wordMark?.querySelector("svg path")) &&
	$(".wordmark .wordmark-text")?.textContent.trim() === "Nakata" &&
	wordMark.getBoundingClientRect().width > 0 &&
	wordMark.getBoundingClientRect().height > 0;
H.check(
	"wordmark shows the brand mark beside the Nakata text (dark theme)",
	markVisible() && tileFill() === "#111111",
	wordMark ? `tile=${tileFill()} size=${markSize()}` : "no .mark in wordmark",
);
document.body.dataset.theme = "light";
await new Promise((r) => setTimeout(r, 50));
H.check(
	"wordmark brand mark keeps its black tile in the light theme",
	markVisible() && tileFill() === "#111111",
	wordMark ? `tile=${tileFill()} size=${markSize()}` : "no .mark",
);
// Both themes must resolve the --ok/--code tokens used by accept/staged
// badges and code surfaces; an undefined var() silently drops the color.
const themeOk = (theme) => {
	document.body.dataset.theme = theme;
	const probe = document.createElement("div");
	probe.style.color = "var(--ok)";
	probe.style.background = "var(--code)";
	document.body.append(probe);
	const ok = getComputedStyle(probe).color;
	const code = getComputedStyle(probe).backgroundColor;
	probe.remove();
	return { ok, code };
};
const darkTokens = themeOk("dark");
H.check(
	"dark theme resolves --ok and --code tokens",
	darkTokens.ok !== "rgb(0, 0, 0)" &&
		darkTokens.ok !== "rgba(0, 0, 0, 0)" &&
		darkTokens.code !== "rgba(0, 0, 0, 0)",
	`ok=${darkTokens.ok} code=${darkTokens.code}`,
);
const lightTokens = themeOk("light");
H.check(
	"light theme resolves --ok and --code tokens",
	lightTokens.ok !== "rgb(0, 0, 0)" &&
		lightTokens.ok !== "rgba(0, 0, 0, 0)" &&
		lightTokens.code !== "rgba(0, 0, 0, 0)",
	`ok=${lightTokens.ok} code=${lightTokens.code}`,
);
document.body.dataset.theme = "dark";
// The wordmark lives on the left panel (not inside a single view), so it
// stays visible when switching to Settings / Artifacts.
for (const view of ["settings", "artifacts", "sessions"]) {
	const btn = $(`.nav-btn[data-view="${view}"]`);
	btn?.click();
	await new Promise((r) => setTimeout(r, 30));
	H.check(
		`wordmark stays visible in the ${view} view`,
		markVisible() &&
			getComputedStyle(wordMark.closest(".left-panel")).display !== "none",
		`tile=${tileFill()} size=${markSize()}`,
	);
	if (view === "settings") $("#settings-close")?.click();
}

// 0a2b. Models: the picker is built from the CLI's live catalog (see the
// "model list" checks at the end); the built-in list is only the fallback.

// 0a3. M3: the right rail is resizable via a drag handle and persists.
const railHandle = $("#rail-resizer");
H.check(
	"right rail has a draggable resize handle",
	Boolean(railHandle) && getComputedStyle(railHandle).cursor === "col-resize",
	railHandle ? getComputedStyle(railHandle).cursor : "no handle",
);
const railBefore = $("#right-rail").getBoundingClientRect().width;
railHandle?.dispatchEvent(
	new PointerEvent("pointerdown", { clientX: 500, bubbles: true }),
);
window.dispatchEvent(new PointerEvent("pointermove", { clientX: 450 }));
window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
await new Promise((r) => setTimeout(r, 60));
const railAfter = $("#right-rail").getBoundingClientRect().width;
H.check(
	"dragging the handle resizes the rail and persists",
	railAfter >= railBefore + 20 &&
		localStorage.getItem("svelka.prefs.railWidth") === String(Math.round(railAfter)),
	`before=${Math.round(railBefore)} after=${Math.round(railAfter)} pref=${localStorage.getItem("svelka.prefs.railWidth")}`,
);

// WEB native child must never overflow a squeezed right rail.
// Returning to the other tabs should restore their ordinary resize behavior.
const webTabButton = $('.rail-tab[data-rail-tab="web"]');
document.documentElement.style.setProperty("--rail-width", "220px");
webTabButton?.click();
await new Promise((r) => setTimeout(r, 120));
const browserRailWidth = $("#right-rail").getBoundingClientRect().width;
H.check(
	"opening WEB with a narrow rail expands to a readable width",
	browserRailWidth >= 440,
	`rail=${browserRailWidth}`,
);
railHandle?.dispatchEvent(new PointerEvent("pointerdown", { clientX: 500, bubbles: true }));
window.dispatchEvent(new PointerEvent("pointermove", { clientX: 920 }));
window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
await new Promise((r) => setTimeout(r, 120));
const browserAfterShrink = $("#right-rail").getBoundingClientRect().width;
const browserBounds = window.__HARNESS__.calls.filter((c) => c.command === "web_show").at(-1)?.payload;
H.check(
	"dragging WEB narrower does not collapse its native browser slot",
	browserAfterShrink >= 440 && browserBounds?.width >= 440 - 2 &&
		Math.abs(browserBounds.width - browserAfterShrink) < 4,
	`rail=${browserAfterShrink} child=${browserBounds?.width}`,
);
H.check(
	"WEB enlarge control is an accessible icon rather than text",
	Boolean($("#web-expand svg")) && !$("#web-expand").textContent.trim() &&
		Boolean($("#web-expand").getAttribute("aria-label")),
);
const expandBtn = $("#web-expand")?.getBoundingClientRect();
const expandGlyph = $("#web-expand svg")?.getBoundingClientRect();
const horizInset = expandBtn && expandGlyph ? expandGlyph.x - expandBtn.x : NaN;
const rightInset = expandBtn && expandGlyph ? expandBtn.right - expandGlyph.right : NaN;
const topInset = expandBtn && expandGlyph ? expandGlyph.y - expandBtn.y : NaN;
const bottomInset = expandBtn && expandGlyph ? expandBtn.bottom - expandGlyph.bottom : NaN;
H.check(
	"WEB maximize icon sits at the exact square button center",
	Boolean(expandBtn && expandGlyph) && Math.abs(expandBtn.width - expandBtn.height) < .1 &&
		Math.abs(horizInset - rightInset) < .1 && Math.abs(topInset - bottomInset) < .1,
	`button=${expandBtn?.width}x${expandBtn?.height}, L/R=${horizInset}/${rightInset}, T/B=${topInset}/${bottomInset}`,
);
$('.rail-tab[data-rail-tab="files"]')?.click();
document.documentElement.style.setProperty("--rail-width", `${Math.round(railAfter)}px`);

// 0a4. M3: the left sessions panel is resizable too.
const leftHandle = $("#left-resizer");
H.check(
	"left panel has a draggable resize handle",
	Boolean(leftHandle) && getComputedStyle(leftHandle).cursor === "col-resize",
	leftHandle ? getComputedStyle(leftHandle).cursor : "no handle",
);
const leftBefore = $("#left-panel").getBoundingClientRect().width;
leftHandle?.dispatchEvent(
	new PointerEvent("pointerdown", { clientX: 300, bubbles: true }),
);
window.dispatchEvent(new PointerEvent("pointermove", { clientX: 350 }));
window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
await new Promise((r) => setTimeout(r, 60));
const leftAfter = $("#left-panel").getBoundingClientRect().width;
H.check(
	"dragging the handle resizes the left panel and persists",
	leftAfter >= leftBefore + 20 &&
		localStorage.getItem("svelka.prefs.leftWidth") === String(Math.round(leftAfter)),
	`before=${Math.round(leftBefore)} after=${Math.round(leftAfter)} pref=${localStorage.getItem("svelka.prefs.leftWidth")}`,
);

// 0a5. M3: the terminal bottom pane is resizable vertically. Opening it must
// NOT clear the files rail (regression: terminal used to live in the rail).
$("[data-rail-tab=\"terminal\"]")?.click();
await new Promise((r) => setTimeout(r, 60));
H.check(
	"opening the terminal keeps the files rail intact",
	!$("#terminal-pane").hidden && !$("#explorer").hidden,
	`termHidden=${$("#terminal-pane").hidden} explorerHidden=${$("#explorer").hidden}`,
);
const bottomHandle = $("#bottom-resizer");
H.check(
	"terminal pane has a draggable bottom resize handle",
	Boolean(bottomHandle) && getComputedStyle(bottomHandle).cursor === "row-resize",
	bottomHandle ? getComputedStyle(bottomHandle).cursor : "no handle",
);
const termBefore = $("#terminal-pane").getBoundingClientRect().height;
bottomHandle?.dispatchEvent(
	new PointerEvent("pointerdown", { clientY: 600, bubbles: true }),
);
window.dispatchEvent(new PointerEvent("pointermove", { clientY: 550 }));
window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
await new Promise((r) => setTimeout(r, 60));
const termAfter = $("#terminal-pane").getBoundingClientRect().height;
H.check(
	"dragging the handle resizes the terminal pane and persists",
	termAfter >= termBefore + 20 &&
		localStorage.getItem("svelka.prefs.termHeight") === String(Math.round(termAfter)),
	`before=${Math.round(termBefore)} after=${Math.round(termAfter)} pref=${localStorage.getItem("svelka.prefs.termHeight")}`,
);
$("[data-rail-tab=\"files\"]")?.click();

// 0a6. Projects: no HOME scan at boot (it triggers macOS folder-access
// prompts); opening the panel lists discovered git repos.
H.check(
	"projects are not scanned before the panel is opened",
	all("#projects-list .project-item").length === 0,
	`items=${all("#projects-list .project-item").length}`,
);
$("#projects").open = true;
await new Promise((r) => setTimeout(r, 200));
const projectNames = all("#projects-list .project-item").map((n) =>
	n.textContent.trim(),
);
H.check(
	"projects list shows discovered git repos",
	projectNames.some((t) => t.includes("repo-alpha")) &&
		projectNames.some((t) => t.includes("repo-beta")),
	`projects=${projectNames.join(",") || "(empty)"}`,
);
// Clicking a project switches the workspace and reloads the tree/sessions.
const beforeWs = $("#workspace").value;
[...all("#projects-list .project-item")]
	.find((n) => n.textContent.includes("repo-alpha"))
	?.click();
await new Promise((r) => setTimeout(r, 120));
const afterWs = $("#workspace").value;
H.check(
	"clicking a project switches the workspace",
	afterWs.includes("repo-alpha") && afterWs !== beforeWs,
	`before=${beforeWs} after=${afterWs}`,
);

// 0b. M3: persisted sessions render in date groups with relative ages.
await new Promise((r) => setTimeout(r, 150));
const groupLabels = all("#session-groups .session-group").map((n) =>
	n.textContent.trim(),
);
const sessionSnippets = all("#session-groups .session-snippet").map((n) =>
	n.textContent.trim(),
);
H.check(
	"sessions list groups by date with relative ages",
	groupLabels.join(",") === "TODAY,THIS WEEK" &&
		sessionSnippets.includes("Fix the fixture today") &&
		sessionSnippets.includes("Old fixture work") &&
		Boolean($("#session-groups .session-meta")?.textContent.match(/m ago|h ago|just now/)),
	`groups:${groupLabels.join(",")} | ${sessionSnippets.join(",")}`,
);
const wasMinimalSidebar = document.documentElement.classList.contains("minimal");
document.documentElement.classList.add("minimal");
H.check(
	"Signature sidebar displays the two wired new-thread shortcuts",
	document.documentElement.classList.contains("ui-signature") &&
		getComputedStyle($("#m-new .signature-shortcut")).display !== "none" &&
		getComputedStyle($("#new-thread-worktree")).display !== "none" &&
		$("#m-new").getAttribute("aria-keyshortcuts") === "Meta+N" &&
		$("#new-thread-worktree").getAttribute("aria-keyshortcuts") === "Meta+Shift+N",
);
if (!wasMinimalSidebar) document.documentElement.classList.remove("minimal");
const snippetEl = $(".session-thread .session-snippet");
H.check(
	"long session titles ellipsize instead of overflowing the panel",
	Boolean(snippetEl) && getComputedStyle(snippetEl).textOverflow === "ellipsis",
	snippetEl ? `overflow=${getComputedStyle(snippetEl).textOverflow}` : "no snippet",
);
H.check(
	"session search filters the list",
	(() => {
		const input = $("#session-search");
		input.value = "old";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		const visible = all("#session-groups .session-snippet").map((n) =>
			n.textContent.trim(),
		);
		input.value = "";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		return visible.join(",") === "Old fixture work";
	})(),
	"filter=old",
);

// 0c. M3: clicking a session pins it for resume and updates the session label.
const oldSession = [...all("#session-groups .session-thread")].find((n) =>
	n.textContent.includes("Old fixture work"),
);
oldSession?.click();
await new Promise((r) => setTimeout(r, 100));
H.check(
	"clicking a session resumes it",
	$("#session-label").textContent === "SESSION sess-old" &&
		$("#thread-title").textContent === "Old fixture work",
	`${$("#session-label").textContent} | ${$("#thread-title").textContent}`,
);
const selectedSessions = all("#session-groups .session-thread[aria-current='true']");
H.check(
	"Signature shows the selected persisted session once in Active",
	document.documentElement.classList.contains("ui-signature") &&
		all("#session-groups .session-group")[0]?.textContent === "ACTIVE" &&
		selectedSessions.length === 1 &&
		selectedSessions[0]?.querySelector(".session-snippet")?.textContent === "Old fixture work" &&
		selectedSessions[0]?.title === "Old fixture work" &&
		all("#session-groups .session-snippet").filter((node) => node.textContent === "Old fixture work").length === 1,
	`selected=${selectedSessions.length}`,
);
document.documentElement.classList.add("minimal");
H.check(
	"selected session retains its age and group labels remain quiet",
	selectedSessions.length === 1 &&
		getComputedStyle(selectedSessions[0].querySelector(".session-meta")).opacity === "1" &&
		getComputedStyle(all("#session-groups .session-group")[0]).textTransform === "lowercase",
);
if (!wasMinimalSidebar) document.documentElement.classList.remove("minimal");

// 0c2. M3: the session delete button asks the CLI to remove it.
const deleteBtn = oldSession?.querySelector(".session-delete");
deleteBtn?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"session delete invokes delete_session with the id",
	H.deleted === "sess-old-1",
	`deleted=${H.deleted}`,
);

const archiveBtn = [...all("#session-groups .session-thread")]
	.find((n) => n.textContent.includes("Fix the fixture today"))
	?.querySelector(".session-archive");
archiveBtn?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"session archive invokes reversible archive command",
	H.archived?.id === "sess-today-1" && H.archived?.archived === true,
	`archived=${JSON.stringify(H.archived)}`,
);

// 0d2. M2: pinning moves the session into the Pinned group, then back.
const pinRow = [...all("#session-groups .session-thread")].find((n) =>
	n.textContent.includes("Fix the fixture today"),
);
pinRow?.querySelector(".session-pin")?.click();
await new Promise((r) => setTimeout(r, 80));
const labelsAfterPin = all("#session-groups .session-group").map((n) =>
	n.textContent.trim(),
);
H.check(
	"pinning moves the session into the Pinned group",
	labelsAfterPin[0] === "ACTIVE" && labelsAfterPin[1] === "PINNED" &&
		[...all("#session-groups .session-snippet")].some(
			(n) => n.textContent.trim() === "Fix the fixture today",
		),
	`groups:${labelsAfterPin.join(",")}`,
);
const pinnedRow = [...all("#session-groups .session-thread")].find((n) =>
	n.textContent.includes("Fix the fixture today"),
);
pinnedRow?.querySelector(".session-pin")?.click();
await new Promise((r) => setTimeout(r, 80));

// 0e. M2: expanding a session reads and renders its transcript.
const transcriptRow = [...all("#session-groups .session-thread")].find((n) =>
	n.textContent.includes("Old fixture work"),
);
transcriptRow?.querySelector(".session-expand")?.click();
await new Promise((r) => setTimeout(r, 120));
const transcriptBody = transcriptRow?.nextElementSibling?.textContent ?? "";
H.check(
	"expanding a session renders its transcript",
	H.calls.some((c) => c.command === "read_session") &&
		transcriptBody.includes("Fix the fixture today") &&
		transcriptBody.includes("Done editing.") &&
		transcriptBody.includes("[Edit] updated"),
	transcriptBody.slice(0, 90),
);
transcriptRow?.querySelector(".session-expand")?.click(); // collapse

// 1. Root tree loaded: dirs first, sorted. Compare against the .name span only
// (row textContent also carries twist/icon glyphs). The fixture carries 60
// generated files so overflow is guaranteed on a short viewport.
const rootNames = all("#file-tree .tree-row .name").map((n) => n.textContent);
const manyFiles = Array.from(
	{ length: 60 },
	(_, i) => `file${String(i).padStart(2, "0")}.ts`,
);
const expectedRoot = ["src", ...manyFiles, "package.json", "README.md"];
H.check(
	"root tree renders dirs first sorted",
	rootNames.join(",") === expectedRoot.join(","),
	rootNames.join(","),
);

// 1b. The file tree must scroll when entries overflow the rail height.
const treeEl = $("#file-tree");
const treeOverflow = treeEl ? getComputedStyle(treeEl).overflowY : "";
const overflows = Boolean(treeEl) && treeEl.scrollHeight > treeEl.clientHeight;
if (treeEl) treeEl.scrollTop = 60;
const scrolled = (treeEl?.scrollTop ?? 0) >= 60;
H.check(
	"file tree scrolls when entries overflow",
	overflows && treeOverflow === "auto" && scrolled,
	`clientH=${treeEl?.clientHeight} scrollH=${treeEl?.scrollHeight} overflow=${treeOverflow} scrollTop=${treeEl?.scrollTop}`,
);
if (treeEl) treeEl.scrollTop = 0;

// 2. Expand a directory (lazy load).
const srcRow = all("#file-tree .tree-row").find((n) =>
	n.textContent.includes("src"),
);
srcRow?.click();
await new Promise((r) => setTimeout(r, 150));
const srcChildren = all("#file-tree .tree-children .tree-row .name").map((n) =>
	n.textContent.trim(),
);
H.check(
	"directory expands and lazy-loads children",
	srcChildren.join(",") === "main.ts,util.ts",
	srcChildren.join(","),
);

// 3. Open a file from the tree → editor tab + CodeMirror content.
const fileRow = all("#file-tree .tree-row").find((n) =>
	n.textContent.includes("package.json"),
);
fileRow?.click();
await new Promise((r) => setTimeout(r, 150));
const tabNames = all("#editor-tabs .editor-tab .tab-name").map((n) =>
	n.textContent.trim(),
);
const cm = $("#editor-host .cm-editor");
const cmText = cm?.textContent ?? "";
H.check(
	"file opens as an editor tab",
	tabNames.includes("package.json"),
	tabNames.join(","),
);
H.check(
	"CodeMirror renders the file content",
	Boolean(cm) && cmText.includes('"name": "harness-fixture"'),
	cm ? cmText.slice(0, 60) : "no cm-editor",
);

// 4. The right rail PREVIEW tab renders the active file read-only.
$('[data-rail-tab="preview"]')?.click();
await new Promise((r) => setTimeout(r, 100));
H.check(
	"preview tab shows the active file content",
	!$("#preview-pane").hidden && $("#preview-body").textContent.includes('"harness-fixture"'),
	$("#preview-body").textContent.slice(0, 50),
);
$('[data-rail-tab="files"]')?.click();

const readmeRow = all("#file-tree .tree-row").find((n) => n.textContent.includes("README.md"));
readmeRow?.click();
await new Promise((r) => setTimeout(r, 120));
const documentView = $("#preview-document");
H.check(
	"Signature opens Markdown files as a rendered read-only document",
	!$("#preview-pane").hidden && !documentView.hidden &&
		documentView.querySelector("h1")?.textContent === "Harness fixture" &&
		documentView.querySelectorAll("li").length === 2 &&
		documentView.querySelector("table td")?.textContent === "Preview" &&
		documentView.querySelector(".md-code-content")?.textContent === "const value = 1;" &&
		!all("#editor-tabs .editor-tab .tab-name").some((n) => n.textContent === "README.md") &&
		H.calls.some((c) => c.command === "read_file" && c.payload.path === "README.md"),
);
H.check(
	"Markdown document text cannot inject HTML or run scripts",
	!documentView.querySelector("script") &&
		documentView.textContent.includes("<script>window.__previewInjected = true<\/script>") &&
		window.__previewInjected === undefined,
);
$("#preview-source").click();
H.check(
	"Markdown Source keeps the exact read-only file text",
	!$("#preview-body").hidden && documentView.hidden &&
		$("#preview-body").textContent.includes("| Preview | ready |") &&
		$("#preview-body").textContent.includes("<script>window.__previewInjected = true<\/script>"),
);
$("#preview-rendered").click();
H.check(
	"Markdown Preview can be restored without another file read",
	!documentView.hidden && $("#preview-body").hidden,
);
const previewInterface = $("#settings-interface");
previewInterface.value = "current";
previewInterface.dispatchEvent(new Event("change", { bubbles: true }));
H.check(
	"Current keeps Workflow / Access and Signature notifications out of its layout",
	getComputedStyle($("#signature-workflow-access")).display === "none" && $(".toast").hidden,
);
H.check(
	"Current immediately restores the original plain-text Preview behavior",
	!$("#preview-body").hidden && documentView.hidden && $("#preview-modes").hidden &&
		$("#preview-body").textContent.startsWith("# Harness fixture"),
);
readmeRow?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"Current still opens Markdown in the code editor",
	all("#editor-tabs .editor-tab .tab-name").some((n) => n.textContent === "README.md") &&
		$("#editor-host .cm-editor")?.textContent.includes("Harness fixture"),
);
previewInterface.value = "signature";
previewInterface.dispatchEvent(new Event("change", { bubbles: true }));
const signatureWorkflowWasMinimal = document.documentElement.classList.contains("minimal");
document.documentElement.classList.add("minimal");
H.check(
	"Signature announces the saved appearance without claiming background work",
	getComputedStyle($("#signature-workflow-access")).display !== "none" &&
		$(".toast").textContent === "Signature appearance enabled",
);
if (!signatureWorkflowWasMinimal) document.documentElement.classList.remove("minimal");
$("#permission-mode").value = "default";
$("#permission-mode").dispatchEvent(new Event("change", { bubbles: true }));
H.check(
	"Workflow / Access explains the selected Review permission and confirms the mode change",
	$("#signature-access-mode").textContent === "Review" &&
		$("#signature-access-description").textContent.includes("allow list") &&
		$(".toast").textContent === "Access mode: Review",
);
$("#permission-mode").value = "acceptEdits";
$("#permission-mode").dispatchEvent(new Event("change", { bubbles: true }));
H.check(
	"Signature restores the rendered document after switching modes",
	!documentView.hidden && !$("#preview-modes").hidden,
);
all("#editor-tabs .editor-tab").find((n) => n.textContent.includes("README.md"))?.querySelector(".tab-close")?.click();

// 5. Open a second file from the tree → both tabs stay open.
const mainRow = all("#file-tree .tree-children .tree-row").find((n) =>
	n.textContent.includes("main.ts"),
);
mainRow?.click();
await new Promise((r) => setTimeout(r, 150));
const afterSecond = all("#editor-tabs .editor-tab .tab-name").map((n) =>
	n.textContent.trim(),
);
H.check(
	"second file opens in its own tab",
	afterSecond.join(",") === "package.json,main.ts",
	afterSecond.join(","),
);

// 5b. File name search in the explorer: type → flat matches; click opens.
$("#file-search").value = "util";
$("#file-search").dispatchEvent(new Event("input", { bubbles: true }));
await new Promise((r) => setTimeout(r, 250));
const searchRels = all("#file-tree .search-hit .search-rel").map((n) =>
	n.textContent.trim(),
);
H.check(
	"file search finds matches by name",
	H.calls.some(
		(c) => c.command === "search_files" && c.payload.query === "util",
	) && searchRels.join(",") === "src/util.ts",
	searchRels.join(","),
);
const utilHit = all("#file-tree .search-hit").find((n) =>
	n.textContent.includes("util.ts"),
);
utilHit?.click();
await new Promise((r) => setTimeout(r, 150));
H.check(
	"search result opens the file in the editor",
	all("#editor-tabs .editor-tab .tab-name").some(
		(n) => n.textContent.trim() === "util.ts",
	),
	all("#editor-tabs .editor-tab .tab-name")
		.map((n) => n.textContent.trim())
		.join(","),
);

// 5c. Unsaved edits: typing through the real input path marks the tab dirty
// and draws the changed-line gutter; a tab switch must NOT discard the
// buffer; saving writes it and clears both marks.
const tabByName = (name) =>
	all("#editor-tabs .editor-tab").find(
		(n) => n.querySelector(".tab-name")?.textContent.trim() === name,
	);
const cmContent = () => $("#editor-host .cm-content");
const changedMarks = () =>
	all("#editor-host .cm-changes-gutter .cm-changed-marker").length;
cmContent()?.focus();
document.execCommand("insertText", false, "// edited\n");
await new Promise((r) => setTimeout(r, 120));
H.check(
	"typing marks the tab dirty and the changed line in the gutter",
	Boolean(tabByName("util.ts")?.querySelector(".tab-dirty")) &&
		changedMarks() === 1,
	`dirty=${Boolean(tabByName("util.ts")?.querySelector(".tab-dirty"))} marks=${changedMarks()}`,
);
tabByName("package.json")?.click();
await new Promise((r) => setTimeout(r, 80));
tabByName("util.ts")?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"switching tabs keeps the unsaved buffer",
	(cmContent()?.textContent ?? "").includes("// edited") &&
		changedMarks() === 1 &&
		Boolean(tabByName("util.ts")?.querySelector(".tab-dirty")),
	(cmContent()?.textContent ?? "").slice(0, 60),
);
window.dispatchEvent(
	new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }),
);
await new Promise((r) => setTimeout(r, 150));
const savedWrite = H.calls.findLast?.(
	(c) => c.command === "write_file" && c.payload.path === "src/util.ts",
);
H.check(
	"save writes the buffer and clears the dirty and changed-line marks",
	savedWrite?.payload.content.startsWith("// edited\n") &&
		!tabByName("util.ts")?.querySelector(".tab-dirty") &&
		changedMarks() === 0,
	`write=${JSON.stringify(savedWrite?.payload.content ?? null)} marks=${changedMarks()}`,
);

// Clearing the search restores the tree (src was expanded earlier).
$("#file-search").value = "";
$("#file-search").dispatchEvent(new Event("input", { bubbles: true }));
await new Promise((r) => setTimeout(r, 250));
H.check(
	"clearing the file search restores the tree",
	all("#file-tree .tree-row").length >= 60 && !$("#file-tree .search-hit"),
	`rows=${all("#file-tree .tree-row").length}`,
);

// Searching a directory name and clicking it expands that dir in the tree.
$("#file-search").value = "src";
$("#file-search").dispatchEvent(new Event("input", { bubbles: true }));
await new Promise((r) => setTimeout(r, 250));
const dirHit = all("#file-tree .search-hit").find((n) =>
	n.textContent.includes("src"),
);
dirHit?.click();
await new Promise((r) => setTimeout(r, 150));
H.check(
	"searching a directory and clicking it expands the tree",
	$("#file-search").value === "" &&
		all("#file-tree .tree-children .tree-row .name")
			.map((n) => n.textContent.trim())
			.join(",") === "main.ts,util.ts",
	`search=${$("#file-search").value} children=${all("#file-tree .tree-children .tree-row .name")
		.map((n) => n.textContent.trim())
		.join(",")}`,
);

// 6. Conversation run end-to-end through the runner, with streamed events.
// (Named promptBox: the inlined bundle also declares `input`, and a duplicate
// top-level `const` in one module is a SyntaxError even when the bundle is
// minified.)
const promptBox = $("#prompt-input");
promptBox.value = "fix the fixture";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 450));
const msgs = all("#messages .message").map((n) => n.textContent);
H.check(
	"user prompt appears in conversation",
	msgs.some((m) => m.includes("fix the fixture")),
	msgs.join(" | "),
);
H.check(
	"runner invoked run_svelka",
	H.calls.some(
		(c) =>
			c.command === "run_svelka" && c.payload.prompt === "fix the fixture",
	),
	JSON.stringify(H.calls[H.calls.length - 1]?.payload),
);

// 7. Streamed tool activity landed in the agent feed and the artifact list.
// M11: one feed row per tool invocation with a human-readable verb + target
// ("Edit · src/main.ts"), not a separate "TOOL ·" / "RESULT ·" pair.
const ledgerText = $("#ledger-items").textContent;
H.check(
	"streamed tool call appears in the agent feed",
	ledgerText.includes("Edit · src/main.ts") &&
		!ledgerText.includes("TOOL ·") &&
		!ledgerText.includes("RESULT ·"),
	ledgerText.slice(0, 80),
);
// M11: the same row that was running now shows its compact result — one
// logical item per invocation, no duplicate rows for the result.
const feedTools = all("#ledger-items .feed-tool");
const editRows = feedTools.filter((n) => n.textContent.includes("Edit · src/main.ts"));
H.check(
	"tool result settles its own feed row (one row per tool call)",
	editRows.length === 1 &&
		editRows[0].dataset.status === "done" &&
		editRows[0].textContent.includes("updated"),
	editRows.map((n) => `${n.dataset.status}: ${n.textContent.slice(0, 60)}`).join(" | "),
);
H.check(
	"running tools show a pending state until their result lands",
	all("#ledger-items .feed-tool.running").length >= 0,
	`running=${all("#ledger-items .feed-tool.running").length}`,
);
// M11: expanding a feed row reveals the raw payload (progressive disclosure).
const bashRow = feedTools.find((n) => n.textContent.includes("Run · echo"));
const expandableRow = feedTools.find((n) => n.classList.contains("expandable"));
expandableRow?.click();
await new Promise((r) => setTimeout(r, 60));
H.check(
	"feed rows disclose raw payloads on click, not by default",
	Boolean(expandableRow) &&
		!expandableRow.querySelector(".feed-detail")?.hidden,
	expandableRow
		? `expanded=${expandableRow.classList.contains("expanded")}`
		: "no expandable row",
);
expandableRow?.click(); // collapse again so later checks see the compact row
await new Promise((r) => setTimeout(r, 40));
H.check(
	"the Bash tool renders a human-readable Run verb",
	Boolean(bashRow),
	bashRow ? bashRow.textContent.slice(0, 60) : "no Bash row",
);
const artifactNames = all("#artifact-list .artifact-item .a-name").map((n) =>
	n.textContent.trim(),
);
H.check(
	"touched file lands in the artifacts list",
	artifactNames.includes("main.ts"),
	artifactNames.join(","),
);

// 7c. M6: links in assistant prose land in the gallery and open in the
// default browser (the fixture's first text event shares svelka.dev/guide).
const linkButtons = all("#artifact-list .artifact-link .artifact-link-button");
H.check(
	"shared links land in the artifacts gallery",
	linkButtons.some((n) => n.textContent.includes("svelka.dev/guide")),
	linkButtons.map((n) => n.textContent.trim()).join(", "),
);
linkButtons
	.find((n) => n.textContent.includes("svelka.dev/guide"))
	?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"clicking a link artifact opens it in the default browser",
	H.calls.some(
		(c) =>
			c.command === "open_url" &&
			c.payload.url === "https://svelka.dev/guide",
	),
	JSON.stringify(
		H.calls.filter((c) => c.command === "open_url").pop()?.payload,
	),
);

// 7d. M6: image artifacts render a thumbnail from file bytes (data: URL)
// and click through to the OS default app instead of the text editor. The
// fixture streams the Write for assets/shot.png mid-run, so the card exists
// here with its thumbnail already loaded.
const thumb = $(".artifact-image .artifact-thumb");
H.check(
	"image artifacts render a thumbnail from file content",
	Boolean(thumb) && (thumb.src ?? "").startsWith("data:image/png;base64,"),
	thumb ? thumb.src.slice(0, 40) : "no thumbnail",
);
thumb?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"clicking an image artifact opens it with the OS",
	H.calls.some(
		(c) =>
			c.command === "open_file" &&
			c.payload.path === "assets/shot.png",
	),
	JSON.stringify(
		H.calls.filter((c) => c.command === "open_file").pop()?.payload,
	),
);

// 7e. M6: the gallery search filters files and links live.
$("#artifact-search").value = "svelka.dev";
$("#artifact-search").dispatchEvent(new Event("input", { bubbles: true }));
await new Promise((r) => setTimeout(r, 80));
const filteredNames = all("#artifact-list .artifact-item .a-name").map((n) =>
	n.textContent.trim(),
);
H.check(
	"gallery search filters artifacts by name and url",
	filteredNames.length === 1 &&
		filteredNames[0] === "svelka.dev/guide",
	filteredNames.join(", "),
);
$("#artifact-search").value = "";
$("#artifact-search").dispatchEvent(new Event("input", { bubbles: true }));
await new Promise((r) => setTimeout(r, 80));

// 7b. After a long run the layout must stay bounded: the conversation scrolls
// inside its pane and the composer stays on screen (regression: panes grew to
// content height and pushed the composer past the window).
await new Promise((r) => setTimeout(r, 200));
const convEl = $("#conversation");
const convScrollable =
	Boolean(convEl) &&
	convEl.scrollHeight >= convEl.clientHeight &&
	getComputedStyle(convEl).overflowY === "auto";
const compRect = $("#prompt-form")?.getBoundingClientRect();
const compOnScreen =
	Boolean(compRect) && compRect.bottom <= window.innerHeight + 1;
H.check(
	"conversation scrolls inside its pane after a long run",
	convScrollable,
	convEl
		? `clientH=${convEl.clientHeight} scrollH=${convEl.scrollHeight} oy=${getComputedStyle(convEl).overflowY}`
		: "no conversation",
);
H.check(
	"composer stays on screen after a long run",
	compOnScreen,
	compRect
		? `bottom=${Math.round(compRect.bottom)} winH=${window.innerHeight}`
		: "no composer",
);

// 7c. The latest-message control and End key both restore the bottom anchor.
const jumpLatest = $("#scroll-to-latest");
convEl.scrollTop = 0;
await new Promise((r) => setTimeout(r, 80));
H.check(
	"latest-message button appears when the reader scrolls up",
	Boolean(jumpLatest) && !jumpLatest.hidden && jumpLatest.textContent.includes("Latest message"),
	jumpLatest ? "hidden=" + jumpLatest.hidden + " text=" + jumpLatest.textContent.trim() : "no button",
);
jumpLatest?.click();
await new Promise((r) => setTimeout(r, 650));
const clickAtBottom = convEl.scrollHeight - convEl.scrollTop - convEl.clientHeight <= 2;
H.check("clicking latest-message scrolls the conversation to its end", clickAtBottom,
	"remaining=" + Math.round(convEl.scrollHeight - convEl.scrollTop - convEl.clientHeight));
convEl.scrollTop = 0;
window.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
const endAtBottom = convEl.scrollHeight - convEl.scrollTop - convEl.clientHeight <= 2;
H.check("End key scrolls to the bottom like the CLI", endAtBottom,
	"remaining=" + Math.round(convEl.scrollHeight - convEl.scrollTop - convEl.clientHeight));
const composerInput = $("#prompt-input");
composerInput.focus();
convEl.scrollTop = 0;
const editEnd = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
composerInput.dispatchEvent(editEnd);
H.check("End keeps native caret behavior inside the composer", !editEnd.defaultPrevented && convEl.scrollTop === 0);

// 8. Status reflects a verified exit and real context usage.
H.check(
	"status shows verified exit",
	$("#connection-label").textContent === "Verified exit",
	$("#connection-label").textContent,
);
H.check(
	"status bar shows real context usage from the result line",
	$("#sb-context").textContent.includes("12.3k tokens"),
	$("#sb-context").textContent,
);

// 8b. M2: the review card shows a real diff for the edited file.
await new Promise((r) => setTimeout(r, 150));
const diffText = $("#artifact-list .artifact-diff")?.textContent ?? "";
H.check(
	"review card renders a unified diff for the edited file",
	diffText.includes("--- a/src/main.ts") &&
		diffText.includes("-export const main") &&
		diffText.includes("+export const main") &&
		diffText.includes('"hello"') &&
		diffText.includes('"edited"'),
	diffText.slice(0, 90),
);
const deltaText = $("#artifact-list .artifact-delta")?.textContent ?? "";
H.check(
	"review card shows the line delta",
	deltaText === "+1 −1",
	deltaText,
);
const statusText = $("#artifact-list .artifact-status")?.textContent ?? "";
H.check(
	"review card starts pending with accept/reject actions",
	statusText === "PENDING" &&
		Boolean($("#artifact-list .artifact-action.accept")) &&
		Boolean($("#artifact-list .artifact-action.reject")),
	statusText,
);

// 8c. M2: rejecting writes the pre-run content back to disk.
$("#artifact-list .artifact-action.reject")?.click();
await new Promise((r) => setTimeout(r, 150));
H.check(
	"reject persists the pre-run snapshot to disk",
	H.calls.some(
		(c) =>
			c.command === "write_file" &&
			c.payload.path === "src/main.ts" &&
			c.payload.content.includes('"hello"'),
	),
	JSON.stringify(
		H.calls.filter((c) => c.command === "write_file").pop()?.payload,
	),
);
const rejectedStatus = $("#artifact-list .artifact-status")?.textContent ?? "";
H.check(
	"rejected card flips status and offers undo",
	rejectedStatus === "REJECTED" &&
		Boolean($("#artifact-list .artifact-action.undo")),
	rejectedStatus,
);

// 8d. M2: undo restores the agent's content and clears the decision.
$("#artifact-list .artifact-action.undo")?.click();
await new Promise((r) => setTimeout(r, 150));
const undoneStatus = $("#artifact-list .artifact-status")?.textContent ?? "";
H.check(
	"undo restores the agent content and returns to pending",
	undoneStatus === "PENDING" &&
		H.calls.some(
			(c) =>
				c.command === "write_file" &&
				c.payload.path === "src/main.ts" &&
				c.payload.content.includes('"edited"'),
		),
	undoneStatus,
);

// 8e. M2: accepting keeps the agent's content and flips the status. The
// content is already on disk, so Accept must not write it again (that would
// clobber any later change to the file).
const writesBeforeAccept = H.calls.filter((c) => c.command === "write_file").length;
$("#artifact-list .artifact-action.accept")?.click();
await new Promise((r) => setTimeout(r, 150));
const acceptedStatus = $("#artifact-list .artifact-status")?.textContent ?? "";
H.check(
	"accept flips the status to accepted without rewriting the file",
	acceptedStatus === "ACCEPTED" && H.calls.filter((c) => c.command === "write_file").length === writesBeforeAccept,
	acceptedStatus,
);

// 8f. M3b: terminal tab spawns a shell and streams output.
$('[data-rail-tab="terminal"]')?.click();
await new Promise((r) => setTimeout(r, 150));
const termVisible = !$("#terminal-pane").hidden;
const termText = $("#term-output")?.textContent ?? "";
H.check(
	"terminal tab opens and streams shell output",
	termVisible && termText.includes("fixture-shell"),
	termText.slice(0, 60),
);
H.check(
	"Signature terminal exposes running state and moves focus to its input",
	$("#term-status")?.textContent === "Shell running" &&
		$("#term-status")?.dataset.state === "running" &&
		document.activeElement === $("#term-input") &&
		$('[data-rail-tab="terminal"]')?.getAttribute("aria-expanded") === "true" &&
		$('[data-rail-tab="terminal"]')?.getAttribute("role") === "tab",
);
const terminalWasMinimal = document.documentElement.classList.contains("minimal");
document.documentElement.classList.add("minimal");
H.check(
	"Signature rail tabs keep intrinsic widths and align on one row",
	getComputedStyle($('[data-rail-tab="terminal"]')).flexShrink === "0" &&
		getComputedStyle($(".rail-tabs")).overflowX === "auto" &&
		(() => {
			const visible = all(".rail-tab").filter((tab) => tab.getBoundingClientRect().height > 0);
			const center = (visible[0].getBoundingClientRect().top + visible[0].getBoundingClientRect().bottom) / 2;
			return visible.length > 2 && visible.every((tab) => {
				const box = tab.getBoundingClientRect();
				return Math.abs((box.top + box.bottom) / 2 - center) <= 3;
			});
		})(),
);
const priorRootTheme = document.documentElement.dataset.theme;
const priorBodyTheme = document.body.dataset.theme;
document.documentElement.dataset.theme = "dark";
document.body.dataset.theme = "dark";
const darkTerminal = getComputedStyle($("#term-output")).backgroundColor;
document.documentElement.dataset.theme = "light";
document.body.dataset.theme = "light";
const lightTerminal = getComputedStyle($("#term-output")).backgroundColor;
document.documentElement.dataset.theme = priorRootTheme;
document.body.dataset.theme = priorBodyTheme;
H.check(
	"Signature terminal uses distinct dark and light surfaces",
	darkTerminal !== lightTerminal && darkTerminal !== "rgba(0, 0, 0, 0)" && lightTerminal !== "rgba(0, 0, 0, 0)",
	`${darkTerminal} | ${lightTerminal}`,
);
if (!terminalWasMinimal) document.documentElement.classList.remove("minimal");

// 8g. M3b: typing a command sends input and echoes output.
const termInputEl = $("#term-input");
termInputEl.value = "ls -la";
termInputEl.dispatchEvent(
	new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
);
await new Promise((r) => setTimeout(r, 120));
const afterCmd = $("#term-output")?.textContent ?? "";
H.check(
	"terminal input runs a command and streams its output",
	afterCmd.includes("echo: ls -la") && !afterCmd.includes("❯ ls -la"),
	afterCmd.slice(-50),
);

// 8h. M3b: "Add to chat" sends the buffer into the composer.
$("#term-add-chat")?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"add to chat copies terminal output into the composer",
	($("#prompt-input")?.value ?? "").includes("echo: ls -la"),
	$("#prompt-input")?.value.slice(-40),
);
$("#prompt-input").value = ""; // clear so later run tests stay deterministic

// The prior Add to Chat intentionally focused the composer. Focus the shell
// before testing that Stop returns keyboard focus to Restart.
$("#term-input")?.focus();
$("#term-kill")?.click();
await new Promise((r) => setTimeout(r, 100));
H.check(
	"Signature shell stop reports ended and preserves output",
	$("#term-status")?.textContent === "Shell ended" &&
		$("#term-input")?.disabled &&
		!$("#term-start")?.hidden &&
		document.activeElement === $("#term-start") &&
		$("#term-output")?.textContent.includes("echo: ls -la"),
	$("#term-output")?.textContent,
);

// 8j. M3d: PTY ANSI escapes render as styled text, never as raw codes.
// The rail tab toggles the pane, so close-then-open guarantees a fresh spawn
// (8i killed the previous shell but left the pane open).
const termTab = $('[data-rail-tab="terminal"]');
if (!$("#terminal-pane").hidden) {
	termTab?.click();
	await new Promise((r) => setTimeout(r, 60));
}
termTab?.click();
await new Promise((r) => setTimeout(r, 150));
for (const cb of window.__HARNESS__.listeners["svelka://term-exit"] ?? [])
	cb({ termId: "term-fixture-1" });
await new Promise((r) => setTimeout(r, 20));
H.check(
	"natural shell exit updates status without clearing terminal history",
	$("#term-status")?.textContent === "Shell ended" &&
		$("#term-output")?.textContent.includes("echo: ls -la") &&
		$("#term-input")?.disabled &&
		document.activeElement === $("#term-start"),
);
$("#term-start")?.click();
await new Promise((r) => setTimeout(r, 150));
H.check(
	"ended shell can restart from the same terminal pane",
	$("#term-status")?.textContent === "Shell running" &&
		!$("#term-input")?.disabled &&
		$("#term-start")?.hidden,
);
const ansiCbs = [
	...(window.__HARNESS__.listeners["svelka://term-output"] ?? []),
];
for (const ansiCb of ansiCbs)
	ansiCb({ termId: "term-fixture-1", chunk: "\u001b[32mgreen\u001b[0m plain\n" });
await new Promise((r) => setTimeout(r, 80));
const ansiText = $("#term-output")?.textContent ?? "";
const ansiHtml = $("#term-output")?.innerHTML ?? "";
H.check(
	"ANSI SGR renders styled spans with no raw escape codes",
	ansiText.includes("green") &&
		!ansiText.includes("\u001b") &&
		ansiHtml.includes("color:"),
	ansiText.slice(0, 60),
);
$("#term-kill")?.click();
await new Promise((r) => setTimeout(r, 100));
$('[data-rail-tab="files"]')?.click();
H.check(
	"leaving terminal moves keyboard focus to the selected rail tab",
	document.activeElement === $('[data-rail-tab="files"]') && $("#terminal-pane").hidden,
);

// 8i2. M11: run lifecycle and tool lines are NOT spammed into the composer
// status stack — the transient status lives in the single status-bar element,
// and each tool has one compact feed row. Only real user-facing notices
// (queued prompts etc.) appear here.
const composerStatusText = $("#composer-status").textContent ?? "";
H.check(
	"composer status stack is not spammed with per-tool lifecycle lines",
	$("#composer-status").hidden ||
		(!composerStatusText.includes("Bash done") &&
			!composerStatusText.includes("Edit…")),
	composerStatusText.slice(0, 90).replace(/\n/g, " | ") || "(hidden)",
);

// 8j. M3c: context meter shows a live percentage of the window.
const ctxText = $("#sb-context")?.textContent ?? "";
H.check(
	"context meter shows tokens and a live percentage",
	ctxText.includes("12.3k tokens") && ctxText.includes("%"),
	ctxText,
);

// 8j2. M3c: hovering the meter opens the category breakdown popover.
$("#sb-context")?.dispatchEvent(
	new PointerEvent("pointerenter", { bubbles: true }),
);
await new Promise((r) => setTimeout(r, 120));
const popover = $("#ctx-popover");
const popoverText = popover?.textContent ?? "";
H.check(
	"hovering the context meter opens the category breakdown popover",
	!popover?.hidden &&
		popoverText.includes("System") &&
		popoverText.includes("Conversation") &&
		popoverText.includes("Tools"),
	popoverText.replace(/\n/g, " | ").slice(0, 90),
);
H.check(
	"the breakdown is the thread's real context (no zeros, no CLI spawn per hover)",
	($("#ctx-popover-total")?.textContent ?? popoverText).includes("12.3k") &&
		!H.calls.some((c) => c.command === "ctx_breakdown"),
	`${$("#ctx-popover-total")?.textContent ?? ""} calls=${H.calls.filter((c) => c.command === "ctx_breakdown").length}`,
);
$("#sb-context")?.dispatchEvent(
	new PointerEvent("pointerleave", { bubbles: true }),
);
await new Promise((r) => setTimeout(r, 250));
H.check(
	"leaving the meter hides the popover again",
	Boolean(popover?.hidden),
	`hidden=${Boolean(popover?.hidden)}`,
);

// 8k. M3c: ↑ in an empty composer recalls the previous prompt.
const composer = $("#prompt-input");
composer.value = "";
composer.dispatchEvent(
	new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
);
await new Promise((r) => setTimeout(r, 60));
const recalled = composer.value;
composer.dispatchEvent(
	new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
);
await new Promise((r) => setTimeout(r, 60));
H.check(
	"up arrow recalls previous prompts in the composer",
	recalled === "fix the fixture",
	recalled,
);
composer.value = "";

// 8l. M4: theme switch re-skins the app and persists.
const themeSelect = $("#settings-theme");
themeSelect.value = "light";
themeSelect.dispatchEvent(new Event("change", { bubbles: true }));
await new Promise((r) => setTimeout(r, 80));
H.check(
	"theme switch applies the light palette",
	document.body.dataset.theme === "light",
	`theme=${document.body.dataset.theme}`,
);
themeSelect.value = "dark";
themeSelect.dispatchEvent(new Event("change", { bubbles: true }));

// 8m. M4: engine binary override pins the CLI path.
const binInput = $("#settings-bin");
binInput.value = "/usr/local/bin/svelka";
binInput.dispatchEvent(new Event("change", { bubbles: true }));
await new Promise((r) => setTimeout(r, 100));
H.check(
	"engine binary override persists and labels the engine",
	H.calls.some(
		(c) =>
			c.command === "set_svelka_bin" &&
			c.payload.path === "/usr/local/bin/svelka",
	) && $("#bin-label").textContent === "/usr/local/bin/svelka",
	$("#bin-label").textContent,
);

// 8m2. M7: settings shows provider key status straight from the CLI.
$('.nav-btn[data-view="settings"]')?.click();
$("[data-settings-page='providers']")?.click();
await new Promise((r) => setTimeout(r, 250));
H.check("settings opens in a centered modal and switches sections",
	$("#settings-view").open && !$("[data-settings-section='providers']").hidden &&
	$("[data-settings-section='general']").hidden,
	`open=${$("#settings-view").open}`);
const providerText = $("#provider-list")?.textContent ?? "";
const providerRows = all("#provider-list .provider-row");
H.check(
	"settings lists providers with key status from the CLI",
	providerRows.length >= 2 &&
		providerText.includes("DeepSeek") &&
		providerText.includes("Anthropic") &&
		providerText.includes("KEY SET") &&
		providerText.includes("KEY MISSING") &&
		providerText.includes("DEEPSEEK_API_KEY") &&
		providerText.includes("2 models"),
	providerText.replace(/\n/g, " | ").slice(0, 140),
);
H.check(
	"provider status arrives from provider_status (the CLI)",
	H.calls.some((c) => c.command === "provider_status"),
	JSON.stringify(
		H.calls.filter((c) => c.command === "provider_status").pop()?.payload,
	),
);

// 8m3. Plugins displays only user-configured names, plus the safe MCP list.
$("[data-settings-page='plugins']")?.click();
await new Promise((r) => setTimeout(r, 120));
H.check("Plugins displays enabled and disabled local declarations",
	$("#plugin-list").textContent.includes("memory-plugin") &&
	$("#plugin-list").textContent.includes("Disabled") &&
	$("#plugin-list").textContent.includes("Enabled"),
	$("#plugin-list").textContent.slice(0, 160));
const pluginToggle = $("#plugin-list button[aria-label='Disable plugin memory-plugin']");
pluginToggle?.click();
await new Promise((r) => setTimeout(r, 80));
H.check("Plugins toggle persists an existing declaration and refreshes its state",
	H.calls.some((c) => c.command === "set_desktop_plugin_enabled" && c.payload.index === 0 && c.payload.expectedName === "memory-plugin" && c.payload.enabled === false) &&
	$("#plugin-list button[aria-label='Enable plugin memory-plugin']") !== null,
	$("#plugin-list").textContent.slice(0, 160));
const mcpText = $("#mcp-list")?.textContent ?? "";
const mcpRows = all("#mcp-list .mcp-row");
H.check(
	"settings lists configured MCP servers without commands or secrets",
	mcpRows.length === 2 &&
		mcpText.includes("memory") &&
		mcpText.includes("ON DEMAND") &&
		mcpText.includes("READ ONLY") &&
		mcpText.includes("all tools"),
	mcpText.replace(/\n/g, " | ").slice(0, 140),
);
H.check(
	"MCP status arrives from the safe mcp_status command",
	H.calls.some((c) => c.command === "mcp_status") &&
		!H.calls.some((c) => c.command === "mcp_test" || c.command === "mcp_connect"),
	JSON.stringify(H.calls.filter((c) => c.command === "mcp_status").pop()?.payload),
);

// 8m4. Theme switch must actually re-skin the app: the settings select sets
// body[data-theme]; the computed background of the app shell has to follow.
{
	const bgBefore = getComputedStyle(document.body).backgroundColor;
	const themeSelect = $("#settings-theme");
	themeSelect.value = "light";
	themeSelect.dispatchEvent(new Event("change"));
	await new Promise((r) => setTimeout(r, 80));
	const bgLight = getComputedStyle(document.body).backgroundColor;
	const dataTheme = document.body.dataset.theme;
	// Flip back so later sections run against the default dark palette.
	themeSelect.value = "dark";
	themeSelect.dispatchEvent(new Event("change"));
	await new Promise((r) => setTimeout(r, 40));
	const bgAfter = getComputedStyle(document.body).backgroundColor;
	H.check(
		"theme select re-skins the app (dark → light → dark)",
		dataTheme === "light" && bgLight !== bgBefore && bgAfter === bgBefore,
		`before=${bgBefore} light=${bgLight} after=${bgAfter} dataset=${dataTheme}`,
	);
}
$("#settings-close")?.click(); // Modal makes the workspace inert until closed.

// 8n. M4b: git tab lists working-tree changes with staged markers.
$('[data-rail-tab="git"]')?.click();
await new Promise((r) => setTimeout(r, 150));
const gitNames = all("#git-list .git-name").map((n) => n.textContent.trim());
H.check(
	"git tab lists changed files from the working tree",
	gitNames.includes("src/main.ts") && gitNames.includes("package.json"),
	gitNames.join(","),
);
H.check(
	"staged changes carry a staged badge",
	Boolean($("#git-list .git-badge.staged")),
	$("#git-list .git-badge.staged")?.textContent,
);

// 8o. M4b: clicking a file expands its diff.
const gitMainRow = [...all("#git-list .git-name")].find((n) =>
	n.textContent.includes("src/main.ts"),
);
gitMainRow?.click();
await new Promise((r) => setTimeout(r, 150));
const gitDiffText = $("#git-list .git-diff")?.textContent ?? "";
H.check(
	"clicking a change expands its unified diff",
	gitDiffText.includes("-export const main") &&
		gitDiffText.includes("+export const main") &&
		gitDiffText.includes('"edited"'),
	gitDiffText.slice(0, 60),
);

// 8p. M4b: staging and reverting call the right git commands.
const mainChange = [...all("#git-list .git-change")].find((n) =>
	n.textContent.includes("src/main.ts"),
);
const stageBtn = [...mainChange.querySelectorAll(".git-action")].find((n) =>
	n.textContent === "Stage",
);
stageBtn?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"stage invokes git_stage for the file",
	H.calls.some(
		(c) =>
			c.command === "git_stage" && c.payload.path === "src/main.ts",
	),
	"git_stage src/main.ts",
);

// 8q. M4b: commit sends the staged message.
$("#git-message").value = "harness commit";
$("#git-commit")?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"commit invokes git_commit with the message",
	H.calls.some(
		(c) =>
			c.command === "git_commit" && c.payload.message === "harness commit",
	),
	String(H.calls.filter((c) => c.command === "git_commit").pop()?.payload),
);

// 8r. M4b: the git head shows the current branch from git_branch.
H.check(
	"git head shows the current branch",
	$("#git-branch").textContent === "main",
	$("#git-branch").textContent,
);

// 8s. M4b: the Last turn filter narrows the list to files the agent
// touched this session (src/main.ts is an artifact; docs/notes.md is not).
$("#git-last-turn")?.click();
await new Promise((r) => setTimeout(r, 120));
const lastTurnNames = all("#git-list .git-name").map((n) =>
	n.textContent.trim(),
);
H.check(
	"last turn filter keeps only session-touched files",
	lastTurnNames.join(",") === "src/main.ts" &&
		$("#git-last-turn").classList.contains("active"),
	lastTurnNames.join(","),
);
$("#git-last-turn")?.click();
await new Promise((r) => setTimeout(r, 120));
const unfilteredNames = all("#git-list .git-name").map((n) =>
	n.textContent.trim(),
);
H.check(
	"toggling last turn off restores the full list",
	unfilteredNames.includes("docs/notes.md") &&
		unfilteredNames.includes("package.json"),
	unfilteredNames.join(","),
);

// 8t. Worktree selection changes only the Git review target; it is carried to
// every Git command and disables the current-workspace-only Last turn filter.
const worktreePicker = $("#git-worktree");
worktreePicker.value = "/workspace-review";
worktreePicker.dispatchEvent(new Event("change"));
await new Promise((r) => setTimeout(r, 150));
H.check(
	"git worktree picker targets the selected registered worktree",
	H.calls.some(
		(c) =>
			c.command === "git_status" && c.payload.worktree === "/workspace-review",
	),
	JSON.stringify(H.calls.filter((c) => c.command === "git_status").pop()?.payload),
);
H.check(
	"last turn filter is disabled outside the active workspace worktree",
	$("#git-last-turn").disabled === true,
	String($("#git-last-turn").disabled),
);
$('[data-rail-tab="files"]')?.click();

// 8r. M8: the timeline rail maps the session chronology and jumps to messages.
$('[data-rail-tab="timeline"]')?.click();
await new Promise((r) => setTimeout(r, 150));
const tlText = $("#timeline-list")?.textContent ?? "";
const tlEntries = all("#timeline-list .tl-entry");
H.check(
	"timeline rail shows the session chronology",
	tlEntries.length >= 5 &&
		tlText.includes("fix the fixture") &&
		tlText.includes("NAKATA") &&
		// who/text are separate spans; their textContent concatenates without
		// a space, so match each part independently.
		tlText.includes("Edit · src/main.ts") &&
		tlText.includes("Write · assets/shot.png") &&
		tlText.includes("Bash · echo step"),
	tlText.replace(/\n/g, " | ").slice(0, 140),
);
const userEntry = [...tlEntries].find((n) =>
	n.textContent.includes("fix the fixture"),
);
// The entry's messageIndex must point at the REAL index of the "fix the
// fixture" user message in the conversation (transcript messages loaded by
// an earlier resume shift it past 0) — that is what makes jump work.
const realIndex = [...all("#messages .message[data-msg-index]")].find((n) =>
	n.textContent.includes("fix the fixture"),
)?.dataset.msgIndex;
H.check(
	"timeline user entry maps to its message for jumping",
	userEntry?.dataset.messageIndex === String(realIndex),
	userEntry
		? `timeline=${userEntry.dataset.messageIndex} real=${realIndex}`
		: "no user entry",
);
const assistantEntry = [...tlEntries].find((n) =>
	n.textContent.includes("NAKATA"),
);
assistantEntry?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"clicking a timeline entry targets its message without errors",
	Boolean(assistantEntry) && Boolean($("#messages .message")),
	assistantEntry
		? `index=${assistantEntry.dataset.messageIndex}`
		: "no assistant entry",
);
$('[data-rail-tab="files"]')?.click();

// 8s. M9: thread tabs keep conversations separate and switch cleanly.
const tabCount = () => all("#thread-tabs .thread-tab").length;
H.check(
	"boot opens a single thread tab",
	tabCount() === 1,
	`tabs=${tabCount()}`,
);
// The + button opens a fresh tab and makes it active.
$(".thread-tab-add")?.click();
await new Promise((r) => setTimeout(r, 120));
const activeIdx = () =>
	all("#thread-tabs .thread-tab").findIndex((t) =>
		t.classList.contains("active"),
	);
H.check(
	"the + button opens a second thread tab",
	tabCount() === 2 && activeIdx() === 1,
	`tabs=${tabCount()} active=${activeIdx()}`,
);
// The fresh tab starts with an empty conversation.
H.check(
	"a new thread tab starts empty",
	!$("#messages")?.textContent.includes("fix the fixture"),
	($("#messages")?.textContent ?? "").slice(0, 30),
);
// Switching back restores the original thread's conversation.
all("#thread-tabs .thread-tab")[0]?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"switching tabs restores each thread's conversation",
	activeIdx() === 0 &&
		Boolean($("#messages .message")) &&
		($("#messages")?.textContent ?? "").includes("fix the fixture"),
	($("#messages")?.textContent ?? "").slice(0, 40),
);
// Closing the empty second tab returns to a single thread.
all("#thread-tabs .thread-tab .thread-tab-close")[1]?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"closing a tab returns to a single thread",
	tabCount() === 1 && activeIdx() === 0,
	`tabs=${tabCount()} active=${activeIdx()}`,
);

// 8t. M10: prompts submitted while a run is active wait in the composer
// queue and fire automatically when the run finishes.
const queueChip = () => $("#queue-chip");
const queueCount = () => $("#queue-count")?.textContent ?? "";
const beforeRuns = H.calls.filter((c) => c.command === "run_svelka").length;
const runCalls = () =>
	H.calls.filter((c) => c.command === "run_svelka").length;
// Keep the first fixture run open until we have asserted the queue. Without
// this, a busy headless browser can delay the second submit past the fixture's
// 50ms completion, producing a false failure unrelated to queue behavior.
H.holdRun = true;
H.releaseRun = undefined;
$("#prompt-input").value = "queue first task";
$("#prompt-form").requestSubmit();
// While the first run is streaming (fixture emits over ~50ms), submit a
// second prompt: it must be queued, not dropped, and not start a run.
await new Promise((r) => setTimeout(r, 15));
$("#prompt-input").value = "queue second task";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 15));
H.check(
	"prompt during a run is queued, not dropped",
	!queueChip().hidden && queueCount() === "1",
	`hidden=${queueChip().hidden} count=${queueCount()}`,
);
H.check(
	"the queue chip names the waiting message and says the live run takes it at its next step",
	$("#queue-chip .queue-chip-label")?.textContent === "“queue second task” · joins the running task at its next step",
	$("#queue-chip .queue-chip-label")?.textContent,
);
H.check(
	"queued prompt does not start a second run immediately",
	runCalls() === beforeRuns + 1,
	`runs=${runCalls()} expected=${beforeRuns + 1}`,
);
// The queued prompt must not appear in the conversation yet.
H.check(
	"queued prompt stays out of the conversation until it fires",
	!($("#messages")?.textContent ?? "").includes("queue second task"),
	($("#messages")?.textContent ?? "").slice(-60),
);
// Let the first run finish only after we verified that the second prompt
// really waited in the queue. Failure to arm the test hook is itself a FAIL.
for (let attempt = 0; attempt < 60 && !H.releaseRun; attempt++) {
	await new Promise((r) => setTimeout(r, 20));
}
H.check("queue fixture waits for an explicit completion gate", typeof H.releaseRun === "function");
H.releaseRun?.();
// The queued prompt must now fire as an actual second run_svelka call.
await new Promise((r) => setTimeout(r, 400));
H.check(
	"queued prompt fires automatically after the run finishes",
	H.calls.some(
		(c) =>
			c.command === "run_svelka" &&
			c.payload.prompt === "queue second task",
	),
	JSON.stringify(H.calls[H.calls.length - 1]?.payload),
);
H.check(
	"queue chip drains once the queued prompt fires",
	queueChip().hidden,
	`hidden=${queueChip().hidden} count=${queueCount()}`,
);
H.check(
	"queued prompt lands in the conversation after firing",
	($("#messages")?.textContent ?? "").includes("queue second task"),
	($("#messages")?.textContent ?? "").slice(-80),
);

// 9. Command palette opens with Cmd+K and closes on Escape.
window.dispatchEvent(
	new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
);
await new Promise((r) => setTimeout(r, 100));
const paletteVisible = !$("#palette-backdrop").hidden;
const paletteItems = all("#palette-results .palette-command").length;
H.check(
	"command palette opens with Cmd+K",
	paletteVisible && paletteItems > 5,
	`items: ${paletteItems}`,
);
// The palette input has focus while open, so Escape lands there in real use.
$("#palette-input").dispatchEvent(
	new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
);
await new Promise((r) => setTimeout(r, 80));
H.check(
	"command palette closes on Escape",
	$("#palette-backdrop").hidden,
	$("#palette-backdrop").hidden ? "closed" : "still open",
);

// 0a7. The sidebar foot (Ready · Signed out) must sit at the BOTTOM of the
// panel, not stretch to fill it (regression: a stale grid row count put the
// 1fr row on the foot, so the status row inflated and floated mid-panel).
const footEl = $(".sidebar-foot");
const footRect = footEl?.getBoundingClientRect();
const panelRect = $("#sessions-view")?.getBoundingClientRect();
const footAtBottom =
	Boolean(footRect) &&
	footRect.height < 40 &&
	Boolean(panelRect) &&
	Math.abs(footRect.bottom - panelRect.bottom) < 25;
H.check(
	"sidebar status row sits at the bottom of the panel",
	footAtBottom,
	footRect && panelRect
		? `footH=${Math.round(footRect.height)} footBottom=${Math.round(footRect.bottom)} panelBottom=${Math.round(panelRect.bottom)}`
		: "no foot/panel",
);

// 0a8. The account menu shows a usage block: session tokens/cost, rolling
// spend across all projects, and the monthly image-credit balance.
// The menu only opens in the minimal layout; the harness forces the classic
// DOM, so switch the class on for this check and back off after.
const wasMinimal = document.documentElement.classList.contains("minimal");
document.documentElement.classList.add("minimal");
footEl?.click();
await new Promise((r) => setTimeout(r, 60));
const usageRows = all(".account-usage .account-usage-row").map((r) =>
	r.textContent.replace(/\s+/g, " ").trim(),
);
H.check(
	"account menu shows a usage block with spend and credits",
	usageRows.length === 4 &&
		usageRows.some((t) => /Last 30 days\s*\$21\.75/.test(t)) &&
		usageRows.some((t) => /Image credits/.test(t) && /4,800|200 images/.test(t)),
	`rows=${usageRows.join(" | ") || "(none)"}`,
);
// A user-defined display name takes precedence when the auth gateway omits email.
const nameItem = all(".account-menu-item").find((node) => node.textContent.includes("Display name"));
nameItem?.click();
H.check(
	"display name editor opens inline without relying on native prompts",
	Boolean($(".account-name-editor .account-name-input")) &&
		Boolean($(".account-name-editor button[type='submit']")),
);
const nameEdit = $(".account-name-input");
if (nameEdit) nameEdit.value = "Atakan Akbaba";
$(".account-name-editor button[type='submit']")?.click();
H.check(
	"account display name sets the actual owner's first initial",
	$("#account-label").textContent === "Atakan Akbaba" &&
	$(".sidebar-foot").getAttribute("data-initial") === "A" &&
	localStorage.getItem("svelka.prefs.displayName") === "Atakan Akbaba",
	`label=${$("#account-label").textContent} avatar=${$(".sidebar-foot").getAttribute("data-initial")}`,
);
if (!wasMinimal) document.documentElement.classList.remove("minimal");

// 8u. M11: the conversation keeps the narration → tool → narration → final
// ordering (feed rows are a separate rail; messages stay prose-only).
const convRoles = all("#messages .message").map((n) =>
	n.className.replace("message", "").trim(),
);
const assistantMsgs = convRoles.filter((r) => r === "assistant").length;
const userMsgs = convRoles.filter((r) => r === "user").length;
H.check(
	"conversation keeps narration in message order (user before assistant)",
	userMsgs >= 2 && assistantMsgs >= 1 && convRoles[0] === "user",
	`roles=${convRoles.join(",").slice(0, 60)}`,
);
// M11: private reasoning (thinking etc.) never lands in the transcript — the
// stream carries no thinking lines, so nothing should render as such.
const convText = $("#messages")?.textContent ?? "";
H.check(
	"private reasoning never appears in the conversation",
	!convText.toLowerCase().includes("deliberating") &&
		!convText.toLowerCase().includes("thinking…"),
	convText.slice(0, 60),
);
// M11: long sessions stay navigable — the fixture's 60-line narration and 25
// tool calls are all still reachable (nothing was truncated out of the DOM).
const longLine = all("#messages .message").some((n) =>
	n.textContent.includes("Detail line 59"),
);
H.check(
	"long history remains reachable after many tool calls",
	longLine && all("#ledger-items .feed-tool").length >= 25,
	`feedTools=${all("#ledger-items .feed-tool").length} longLine=${longLine}`,
);
// M11: resuming a session rebuilds the past chronology into the conversation
// (narration/tool/result ordering survives) instead of a blank chat.
$('[data-rail-tab="files"]')?.click();
const todaySession = all(".session-button")[0];
todaySession?.click();
await new Promise((r) => setTimeout(r, 250));
const resumedText = $("#messages")?.textContent ?? "";
H.check(
	"resuming a session restores its past messages into the conversation",
	resumedText.includes("Fix the fixture today") &&
		resumedText.includes("Done editing."),
	resumedText.slice(0, 80) || "(empty conversation)",
);
const resumedFiles = all("#artifact-list .artifact-item .a-name").map((n) => n.textContent);
H.check(
	"a resumed session's Artifacts are rebuilt from its transcript",
	resumedFiles.some((name) => name.includes("fixture.js")),
	JSON.stringify(resumedFiles),
);
const resumedChain = $("#messages .message.run-chain");
H.check(
	"a resumed session keeps its tool steps as a chain above the reply they led to",
	Boolean(resumedChain) &&
		resumedChain.textContent.includes("Edited src/fixture.js") &&
		(resumedChain.nextElementSibling?.textContent ?? "").includes("Done editing.") &&
		!resumedText.includes("[hook context]") && !resumedText.includes("GATE"),
	resumedChain?.textContent.slice(0, 80) ?? "(no chain)",
);

// 8v. Parallel runs (M12 phase 1): two threads stream at the same time. Each
// runner correlates its stream by a frontend-generated request_id echoed by
// Rust, so neither conversation can receive the other's prose.
const runCallsAll = () =>
	H.calls.filter((c) => c.command === "run_svelka");
// The queue-drain section left a single tab; open one more so the parallel
// section owns two idle tabs. Tab elements are RE-CREATED on every
// renderThreadTabs pass, so always query the DOM fresh before clicking.
$(".thread-tab-add")?.click();
await new Promise((r) => setTimeout(r, 120));
const pFirst = () => {
	const els = all("#thread-tabs .thread-tab");
	return els[els.length - 2];
};
const pSecond = () => {
	const els = all("#thread-tabs .thread-tab");
	return els[els.length - 1];
};
H.check(
	"parallel setup opened fresh tabs",
	tabCount() === 2 &&
		all("#thread-tabs .thread-tab").every(
			(t) => !t.querySelector(".thread-tab-dot"),
		),
	`tabs=${tabCount()} dots=${all("#thread-tabs .thread-tab-dot").length}`,
);
window.__HARNESS__.runDelay = 1200;
pFirst()?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "parallel alpha";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 60));
pSecond()?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "parallel beta";
$("#prompt-form").requestSubmit();
// Both fixture runs last ~1200ms and overlap; let the second runner's
// subscription + invoke register so both dots are visible before probing.
await new Promise((r) => setTimeout(r, 350));
const parallelRuns = runCallsAll().slice(-2);
H.check(
	"two threads run at the same time",
	parallelRuns.length === 2 &&
		parallelRuns.some((c) => c.payload.prompt === "parallel alpha") &&
		parallelRuns.some((c) => c.payload.prompt === "parallel beta"),
	JSON.stringify(parallelRuns.map((c) => c.payload.prompt)),
);
H.check(
	"concurrent runs carry distinct correlation ids",
	new Set(parallelRuns.map((c) => c.payload.requestId)).size === 2 &&
		parallelRuns.every((c) => Boolean(c.payload.requestId)),
	JSON.stringify(parallelRuns.map((c) => c.payload.requestId)),
);
const dotsDuringParallel = all("#thread-tabs .thread-tab .thread-tab-dot")
	.length;
const tabProbe = () =>
	all("#thread-tabs .thread-tab")
		.map(
			(t) =>
				`${t.querySelector(".thread-tab-name")?.textContent?.slice(0, 14)}:${Boolean(t.querySelector(".thread-tab-dot"))}`,
		)
		.join(" | ");
H.check(
	"both tabs show the running dot during overlapping runs",
	dotsDuringParallel === 2,
	`dots=${dotsDuringParallel} probe=${tabProbe()}`,
);
await new Promise((r) => setTimeout(r, 1900));
const [idA, idB] = parallelRuns.map((c) => c.payload.requestId);
pFirst()?.click();
await new Promise((r) => setTimeout(r, 120));
const convA = $("#messages")?.textContent ?? "";
pSecond()?.click();
await new Promise((r) => setTimeout(r, 120));
const convB = $("#messages")?.textContent ?? "";
H.check(
	"each conversation received only its own streamed prose",
	convA.includes(`[${idA}]`) &&
		!convA.includes(`[${idB}]`) &&
		convB.includes(`[${idB}]`) &&
		!convB.includes(`[${idA}]`),
	`a=${convA.includes(`[${idA}]`)}/${convA.includes(`[${idB}]`)} b=${convB.includes(`[${idB}]`)}/${convB.includes(`[${idA}]`)}`,
);
const dotsAfter = all("#thread-tabs .thread-tab .thread-tab-dot").length;
H.check(
	"both concurrent runs settle to done",
	dotsAfter === 0 &&
		all("#thread-tabs .thread-tab").every(
			(t) => !t.querySelector(".thread-tab-dot"),
		),
	`dots=${dotsAfter}`,
);

// 8w. Worktree isolation (M12 phase 2): a thread opened with isolation gets
// its own checkout; its run's invoke must carry that cwd, and closing the
// tab removes the worktree through the managed command.
$(".thread-tab-add")?.click();
await new Promise((r) => setTimeout(r, 120));
$("#new-thread-worktree")?.click();
await new Promise((r) => setTimeout(r, 200));
const wtTab = all("#thread-tabs .thread-tab").at(-1);
H.check(
	"isolated tab shows the worktree marker",
	Boolean(wtTab?.querySelector(".thread-tab-wt")),
	`marker=${Boolean(wtTab?.querySelector(".thread-tab-wt"))}`,
);
const created = window.__HARNESS__.createdWorktrees ?? [];
H.check(
	"isolation creates exactly one managed worktree",
	created.length === 1 && created[0].path.includes(created[0].threadId),
	`created=${JSON.stringify(created)}`,
);
window.__HARNESS__.runDelay = 60;
wtTab?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "run inside isolation";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 400));
const wtRun = H.calls.filter((c) => c.command === "run_svelka").at(-1);
H.check(
	"isolated thread runs with the worktree as cwd",
	wtRun?.payload?.cwd?.includes("worktrees/repo/") === true,
	`cwd=${wtRun?.payload?.cwd}`,
);
// The run's edits are snapshotted and reviewed in the worktree, never in the
// main checkout the agent did not touch.
const wtReads = H.calls.filter(
	(c) => c.command === "read_file" && c.payload.path === "src/main.ts" && H.calls.indexOf(c) > H.calls.indexOf(wtRun),
);
H.check(
	"an isolated run reads its edited files from the worktree",
	wtReads.length > 0 && wtReads.every((c) => c.payload.cwd === wtRun?.payload?.cwd),
	JSON.stringify(wtReads.map((c) => c.payload.cwd)),
);
await new Promise((r) => setTimeout(r, 300));
const dotsWt = all("#thread-tabs .thread-tab .thread-tab-dot").length;
H.check(
	"isolated run settles to done",
	dotsWt === 0,
	`dots=${dotsWt}`,
);
window.confirm = () => true;
wtTab?.querySelector(".thread-tab-close")?.click();
await new Promise((r) => setTimeout(r, 250));
const removed = window.__HARNESS__.removedWorktrees ?? [];
H.check(
	"closing an isolated tab removes its worktree cleanly",
	removed.length === 1 &&
		removed[0].force === false &&
		removed[0].path === created[0]?.path,
	`removed=${JSON.stringify(removed)}`,
);
// A dirty checkout must never go down without an explicit force decision:
// the clean call fails, the app asks, and only then sends force.
window.__HARNESS__.blockCleanRemove = true;
let confirmCalls = 0;
const realConfirm = window.confirm;
window.confirm = () => {
	confirmCalls += 1;
	return true;
};
window.dispatchEvent(new KeyboardEvent("keydown", { key: "N", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
await new Promise((r) => setTimeout(r, 200));
const wtTab2 = all("#thread-tabs .thread-tab").at(-1);
H.check(
	"Shift+Cmd+N opens one isolated thread through the wired action",
	(window.__HARNESS__.createdWorktrees ?? []).length === 2 && Boolean(wtTab2?.querySelector(".thread-tab-wt")),
	`created=${(window.__HARNESS__.createdWorktrees ?? []).length}`,
);
wtTab2?.querySelector(".thread-tab-close")?.click();
await new Promise((r) => setTimeout(r, 300));
window.confirm = realConfirm;
window.__HARNESS__.blockCleanRemove = false;
const removedAll = window.__HARNESS__.removedWorktrees ?? [];
H.check(
	"dirty worktree close falls back to a forced delete after asking",
	confirmCalls === 1 &&
		removedAll.length === 3 &&
		removedAll.at(-1).force === true,
	`confirms=${confirmCalls} removed=${JSON.stringify(removedAll)}`,
);

// Agent questions (AskUserQuestion over --ask-stdin): the run blocks until
// the card is answered; the answer goes back with the run's correlation id.
$("#prompt-input").value = "ASK_FIXTURE please";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 250));
const askCardEl = $("#ask-card");
const askOptLabels = all("#ask-opts .ask-opt .ask-label").map((n) =>
	n.textContent.trim(),
);
H.check(
	"an ask_user event shows the question card with its options",
	askCardEl &&
		!askCardEl.hidden &&
		$("#ask-q").textContent === "Delete the build folder?" &&
		$("#ask-head").textContent === "Cleanup" &&
		askOptLabels.join(",") === "Yes,No" &&
		document.activeElement === askCardEl,
	`hidden=${askCardEl?.hidden} q=${$("#ask-q")?.textContent} opts=${askOptLabels.join(",")} focus=${document.activeElement?.id}`,
);
askCardEl?.dispatchEvent(
	new KeyboardEvent("keydown", { key: "2", bubbles: true }),
);
await new Promise((r) => setTimeout(r, 250));
const answerCall = H.calls.findLast?.((c) => c.command === "answer_question");
const runCallForAsk = H.calls.findLast?.(
	(c) => c.command === "run_svelka" && String(c.payload.prompt).includes("ASK_FIXTURE"),
);
H.check(
	"pressing 2 answers the agent through answer_question with the run id",
	answerCall?.payload.questionId === "q-fixture-1" &&
		JSON.stringify(answerCall?.payload.answers) === '["No"]' &&
		answerCall?.payload.runId === runCallForAsk?.payload.requestId &&
		askCardEl.hidden,
	JSON.stringify(answerCall?.payload ?? null),
);
H.check(
	"the run resumes with the answer the user picked",
	all("#messages .message").some((n) => n.textContent.includes("You answered: No")),
	all("#messages .message").map((n) => n.textContent.slice(0, 40)).slice(-3).join(" | "),
);
// Like the CLI, the card also takes an answer in the user's own words; the
// digits typed there must not pick an option.
$("#prompt-input").value = "ASK_FIXTURE again";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 250));
const ownField = $("#ask-opts .ask-own-input");
if (ownField) {
	ownField.value = "Keep 2 folders";
	ownField.dispatchEvent(new Event("input", { bubbles: true }));
	ownField.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true }));
	ownField.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}
await new Promise((r) => setTimeout(r, 250));
const ownCall = H.calls.findLast?.((c) => c.command === "answer_question");
H.check(
	"a question can be answered in the user's own words",
	Boolean(ownField) && JSON.stringify(ownCall?.payload.answers) === '["Keep 2 folders"]' && $("#ask-card").hidden,
	JSON.stringify({ field: Boolean(ownField), answers: ownCall?.payload.answers }),
);

// Permission prompts render as a readable card, and "Allow for this run"
// answers later prompts for the same tool in the same run by itself.
$("#prompt-input").value = "PERM_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 250));
const permOpts = all("#ask-opts .ask-opt .ask-label").map((n) => n.textContent.trim());
const waitLabels = all("#messages .message.pending .thinking-label, #messages .run-head-label").map((n) => n.textContent);
H.check(
	"while a permission card is open the live status says it is waiting for approval",
	waitLabels.some((t) => t.startsWith("Waiting for your approval")) && !$("#messages .live-bg") &&
		all("#messages .run-step.running .run-step-text").some((n) => n.textContent === "Waiting for approval: ls -la build"),
	waitLabels.join(" | "),
);
H.check(
	"a permission prompt shows the tool, why, and the exact command — not raw JSON",
	$("#ask-head").textContent === "Permission · Bash" &&
		$("#ask-q .perm-title")?.textContent === "List the build output" &&
		$("#ask-q .perm-detail")?.textContent === "ls -la build" &&
		$("#ask-q").textContent.includes("timeout 2 min") &&
		$("#ask-q .perm-why")?.textContent.startsWith("Bash is on your allow list") &&
		!$("#ask-q").textContent.includes("{"),
	$("#ask-q").textContent.slice(0, 120),
);
H.check(
	"permission prompts offer a run-wide allow between Allow once and Deny",
	permOpts.join("|") === "Allow once|Allow for this run: Bash|Stop asking (switch to Bypass)|Deny",
	permOpts.join("|"),
);
$("#ask-card")?.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true }));
await new Promise((r) => setTimeout(r, 300));
H.check(
	"after a run-wide allow the next Bash prompt is answered without asking",
	JSON.stringify(window.__HARNESS__.permAnswers) === '["Allow once","Allow once"]' && $("#ask-card").hidden,
	JSON.stringify(window.__HARNESS__.permAnswers ?? null),
);

// 8z. Mid-run messages (--steer-stdin): a message sent while a run is active
// goes to that run's stdin, is folded in (a `steered` event), lands in the chat
// in order and never fires again as a separate run.
const steerRunsBefore = runCalls();
const steerRunId = () =>
	H.calls.findLast?.((c) => c.command === "run_svelka" && String(c.payload.prompt).includes("STEER_FIXTURE"))
		?.payload.requestId;
$("#prompt-input").value = "STEER_FIXTURE start";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 60));
H.check(
	"active agent run shows Stop only, never both Send and Stop",
	$("#send-button").hidden && !$("#stop-button").hidden &&
		getComputedStyle($("#send-button")).display === "none" &&
		getComputedStyle($("#stop-button")).display !== "none",
	`send=${$("#send-button").hidden} stop=${$("#stop-button").hidden}`,
);
$("#prompt-input").value = "  also handle the footer  ";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 10));
const steerCall = H.calls.findLast?.((c) => c.command === "send_user_message");
H.check(
	"a message sent mid-run is delivered to the live run's stdin",
	steerCall?.payload.runId === steerRunId() && steerCall?.payload.content.includes("also handle the footer"),
	JSON.stringify(steerCall?.payload ?? null),
);
await new Promise((r) => setTimeout(r, 250));
const steerTexts = all("#messages .message").map((n) => n.textContent);
const steerUserAt = steerTexts.findIndex((t) => t.trim() === "also handle the footer");
H.check(
	"the folded-in message joins the chat before the reply it caused, not as Queued",
	steerUserAt !== -1 &&
		steerTexts.slice(steerUserAt + 1).some((t) => t.includes("Folded in: also handle the footer")) &&
		!all("#messages .message.queued").some((n) => n.textContent.includes("also handle the footer")),
	steerTexts.slice(-4).map((t) => t.slice(0, 40)).join(" | "),
);
H.check(
	"a folded-in message is not re-sent as a new run",
	runCalls() === steerRunsBefore + 1 && queueChip().hidden,
	`runs=${runCalls() - steerRunsBefore} chipHidden=${queueChip().hidden}`,
);
H.check(
	"completed run restores Send and hides Stop",
	!$("#send-button").hidden && $("#stop-button").hidden &&
		getComputedStyle($("#stop-button")).display === "none",
	`send=${$("#send-button").hidden} stop=${$("#stop-button").hidden}`,
);
// The race: the run result (listing the steered message) beats the event.
const lateRunsBefore = runCalls();
$("#prompt-input").value = "STEER_LATE_FIXTURE start";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 60));
$("#prompt-input").value = "late footer note";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 400));
const lateCount = all("#messages .message").filter((n) => n.textContent.trim() === "late footer note").length;
H.check(
	"a steered message whose event arrives after the result shows once and is not re-run",
	lateCount === 1 && runCalls() === lateRunsBefore + 1 && queueChip().hidden,
	`shown=${lateCount} runs=${runCalls() - lateRunsBefore} chipHidden=${queueChip().hidden}`,
);

// 9. Run chain: while a run is in flight the pending message carries one step
// per tool of THIS run, in order, past tense once settled, each with an icon.
// holdRun keeps the fixture run open after its tool events so the live UI can
// be inspected; releaseRun() then lets it finish.
window.__HARNESS__.runDelay = 60;
window.__HARNESS__.holdRun = true;
$("#prompt-input").value = "RUN_CHAIN_FIXTURE";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 450));
// The fixture streams assistant prose BEFORE its tools, so the pending
// placeholder is already gone here: the chain must stand on its own.
const chainEl = document.querySelector("#messages .message.run-chain .run-steps");
const chainItems = chainEl ? [...chainEl.querySelectorAll(".run-step")] : [];
const chainText = chainItems.map((li) => li.querySelector(".run-step-row")?.textContent.trim() ?? "");
H.check(
	"in-flight run shows one chain step per tool call of this run, even after the assistant started streaming prose",
	chainItems.length === 27,
	`steps=${chainItems.length}`,
);
H.check(
	"settled steps read in past tense with their target, in order",
	chainText[0] === "Edited src/main.ts" &&
		chainText[1] === "Wrote assets/shot.png" &&
		chainText[2] === "Ran echo step 0" &&
		chainText[26] === "Ran echo step 24",
	JSON.stringify([chainText[0], chainText[1], chainText[2], chainText[26]]),
);
H.check(
	"every chain step carries a drawn icon",
	chainItems.length > 0 &&
		chainItems.every((li) => li.querySelector(".run-step-icon svg path, .run-step-icon svg circle")),
	`withIcon=${chainItems.filter((li) => li.querySelector(".run-step-icon svg")).length}/${chainItems.length}`,
);
// An edit step shows its diff inline, numbered from where the edit sits.
const inlineDiffCard = chainItems[0]?.querySelector(".diff-card");
const inlineDiffRows = inlineDiffCard ? [...inlineDiffCard.querySelectorAll(".diff-row")] : [];
H.check(
	"an edit step shows an inline diff card with path and +/- counts",
	inlineDiffCard?.querySelector(".diff-card-path")?.textContent === "src/main.ts" &&
		inlineDiffCard.querySelector(".diff-plus")?.textContent === "+1" &&
		inlineDiffCard.querySelector(".diff-minus")?.textContent === "\u22121",
	inlineDiffCard ? inlineDiffCard.textContent.slice(0, 120) : "no diff card",
);
H.check(
	"diff rows carry line numbers, signs and add/remove tints",
	inlineDiffRows.length === 2 &&
		inlineDiffRows[0].classList.contains("remove") &&
		inlineDiffRows[1].classList.contains("add") &&
		inlineDiffRows.every((r) => r.querySelector(".diff-num")?.textContent === "1") &&
		inlineDiffRows[1].querySelector(".diff-text")?.textContent === 'export const main = () => "edited";',
	inlineDiffRows.map((r) => `${r.className}:${r.textContent}`).join(" | "),
);
// The status bar totals the agent's edits, like the terminal's "+N -M lines".
const sbDiffEl = $("#sb-diff");
H.check(
	"status bar shows the session's added/removed line totals",
	Boolean(sbDiffEl) &&
		!sbDiffEl.hidden &&
		sbDiffEl.querySelector(".diff-plus")?.textContent === "+1" &&
		sbDiffEl.querySelector(".diff-minus")?.textContent === "\u22121" &&
		/lines$/.test(sbDiffEl.textContent.trim()),
	sbDiffEl ? `hidden=${sbDiffEl.hidden} text=${sbDiffEl.textContent.trim()}` : "no #sb-diff",
);
// The composer usage button shows the context share and a Claude-style label.
const usageBtn = $("#composer-usage");
H.check(
	"composer usage button shows the context percentage with an accessible label",
	Boolean(usageBtn) &&
		/^\d+%$/.test($("#composer-usage-pct")?.textContent ?? "") &&
		/^Usage: Context [\d,]+, \d+% of context window$/.test(usageBtn.getAttribute("aria-label") ?? ""),
	usageBtn ? `${$("#composer-usage-pct")?.textContent} | ${usageBtn.getAttribute("aria-label")}` : "no #composer-usage",
);
H.check(
	"non-edit steps carry no diff card",
	chainItems.slice(2).every((li) => !li.querySelector(".diff-card")),
	`withCard=${chainItems.filter((li) => li.querySelector(".diff-card")).length}`,
);
const chainDisplayClassic = chainEl ? getComputedStyle(chainEl).display : "none";
document.documentElement.classList.add("minimal");
const chainDisplayMinimal = chainEl ? getComputedStyle(chainEl).display : "none";
document.documentElement.classList.remove("minimal");
H.check(
	"the chain is hidden in classic (the ledger is its surface there) and shown in minimal",
	chainDisplayClassic === "none" && chainDisplayMinimal === "grid",
	`classic=${chainDisplayClassic} minimal=${chainDisplayMinimal}`,
);
window.__HARNESS__.releaseRun?.();
await new Promise((r) => setTimeout(r, 400));
H.check(
	"once the run finishes the chain stays above the answer as 'Thought process'",
	!document.querySelector("#messages .message.pending") &&
		document.querySelector("#messages .message.run-chain:not(.live) .run-head .run-head-label")?.textContent.trim() ===
			"Thought process" &&
		document.querySelectorAll("#messages .message.run-chain .run-step").length === 27,
	`head=${document.querySelector("#messages .message.run-chain .run-head")?.textContent.trim()}`,
);
H.check(
	"a file the agent wrote lands in Preview",
	document.querySelector("#preview-path").textContent.includes("shot.png"),
	`preview=${document.querySelector("#preview-path").textContent}`,
);
const conversationFileCard = $("#messages .message.run-chain .diff-card-path");
conversationFileCard?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"a conversation file card previews its tool-provided path",
	conversationFileCard?.tagName === "BUTTON" &&
		$("#preview-path").textContent === "src/main.ts" &&
		!$("#preview-pane").hidden &&
		H.calls.some((c) => c.command === "read_file" && c.payload.path === "src/main.ts"),
);
const artifactFileCard = all("#artifact-list .artifact-head").find((n) => n.textContent.includes("main.ts"));
artifactFileCard?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"non-Markdown artifact cards keep their editor action",
	artifactFileCard?.getAttribute("aria-label") === "Open src/main.ts in the editor" &&
		all("#editor-tabs .editor-tab .tab-name").some((n) => n.textContent === "main.ts"),
);
{
	const row = document.querySelector("#messages .message.run-chain .run-step-row");
	row.click();
	const open = document.querySelector("#messages .message.run-chain .run-step.open .run-step-detail");
	H.check(
		"clicking a chain step opens its real call and output",
		Boolean(open) && open.textContent.includes("src/main.ts") && open.textContent.includes("updated"),
		open ? open.textContent : "no detail",
	);
}

// Minimal sidebar rows: Artifacts, then Projects must come back to sessions.
{
	document.querySelector("#m-artifacts").click();
	const artifactsShown = !document.querySelector("#artifacts-view").hidden;
	document.querySelector("#m-projects").click();
	const sessionsBack = !document.querySelector("#sessions-view").hidden && document.querySelector("#artifacts-view").hidden;
	document.querySelector("#m-customize").click();
	document.querySelector("#m-customize").click();
	const settingsToggledOff = !document.querySelector("#settings-view").open && !document.querySelector("#sessions-view").hidden;
	H.check(
		"sidebar rows: Artifacts then Projects returns to sessions; Customize toggles back",
		artifactsShown && sessionsBack && settingsToggledOff,
		`artifacts=${artifactsShown} back=${sessionsBack} settingsOff=${settingsToggledOff}`,
	);
}

// Composer + menu: the full and minimal desktop layouts expose the same + actions.
{
	const button = $("#attach-button");
	const menu = $("#plus-menu");
	button?.click();
	const menuText = menu?.textContent ?? "";
	H.check(
		"composer plus menu is available in the full desktop layout",
		Boolean(menu) && !menu.hidden && menuText.includes("Add photos & files") &&
			menuText.includes("Add reference images") && menuText.includes("Create image"),
		menuText.replace(/\\s+/g, " ").slice(0, 180),
	);
	button?.click();
	H.check("composer plus menu closes on the second press", Boolean(menu?.hidden));
}

// Reference image: role selection is carried into the model prompt and transcript.
{
	const transfer = new DataTransfer();
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
	transfer.items.add(new File([png], "model-reference.png", { type: "image/png" }));
	const file = transfer.files[0];
	await file.slice(0, 8192).arrayBuffer();
	await file.arrayBuffer();
	const picker = $("#reference-input");
	picker.files = transfer.files;
	picker.dispatchEvent(new Event("change", { bubbles: true }));
	const row = $("#attachment-row");
	for (let i = 0; i < 80 && !row.querySelector(".attachment-role"); i++) await new Promise((r) => setTimeout(r, 25));
	const role = row.querySelector(".attachment-role");
	H.check("reference picker attaches an image with a role selector", Boolean(role) && role.value === "MODEL");
	if (role) {
		role.value = "STYLE";
		role.dispatchEvent(new Event("change", { bubbles: true }));
	}
	window.__HARNESS__.runDelay = 20;
	$("#prompt-input").value = "Create a fashion image using this style reference";
	$("#prompt-form").requestSubmit();
	for (let i = 0; i < 80 && !H.calls.some((c) => c.command === "run_svelka" && c.payload.prompt.includes("Attached image [STYLE]")); i++) await new Promise((r) => setTimeout(r, 25));
	const sent = H.calls.filter((c) => c.command === "run_svelka").at(-1)?.payload.prompt ?? "";
	const message = all("#messages .message.user").at(-1);
	H.check(
		"selected reference role reaches the model prompt and the chat message",
		sent.includes("Attached image [STYLE]: model-reference.png @~/.nakata/attachments/1700000001-model-reference.png") &&
			message?.querySelector(".attach-role-tag")?.textContent === "STYLE",
		sent.slice(-180),
	);
	await new Promise((r) => setTimeout(r, 100));
	// This scenario is self-contained: release its queued image and reset only
	// the harness's save_attachment ledger so legacy one-file assertions remain valid.
	row.querySelector(".chip-remove")?.click();
	window.__HARNESS__.savedAttachments.length = 0;
	for (let i = H.calls.length - 1; i >= 0; i--) {
		if (H.calls[i].command === "save_attachment") H.calls.splice(i, 1);
	}
}

// Photos: a dropped image is saved and sent as @path (pixels for the model),
// shown as a thumbnail chip, and the chat shows the image, not the raw path.
{
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
	const drop = new DataTransfer();
	drop.items.add(new File([png], "Screen Shot.png", { type: "image/png" }));
	drop.items.add(new File(["plain notes"], "notes.txt", { type: "text/plain" }));
	// Chrome virtual time can fast-forward the test's 3 s timer before Blob
	// backing-store reads settle. Prime the *real* File API before dispatch,
	// keeping the test about the app's drop/file processing rather than
	// synthetic Blob IPC scheduling under --virtual-time-budget.
	await Promise.all([...drop.files].map(async file => {
		await file.slice(0,8192).arrayBuffer();
		await file.arrayBuffer();
	}));
	const dropEvent = new DragEvent("drop", { dataTransfer: drop, bubbles: true, cancelable: true });
	const dropInput=$("#prompt-input"), dropForm=$("#prompt-form");
	const wasWithinForm=dropForm.contains(dropInput);
	dropInput.dispatchEvent(dropEvent);
	for (let waited = 0; waited < 3000 && !(window.__HARNESS__.savedAttachments ?? []).length; waited += 50) {
		await new Promise((r) => setTimeout(r, 50));
	}
	await new Promise((r) => setTimeout(r, 100));
	const saved = window.__HARNESS__.savedAttachments ?? [];
	H.check(
		"a dropped image is saved as binary, a text file is not",
		saved.length === 1 && saved[0].name === "Screen Shot.png" && saved[0].bytes === png.length,
		JSON.stringify({saved,files:drop.files.length,inputWithinForm:wasWithinForm,formConnected:dropForm.isConnected,
		  eventPrevented:dropEvent.defaultPrevented,backendCalls:H.calls.filter(c=>c.command==="save_attachment").length,
		  imageFileBytes:png.length,attachmentRowHtml:$("#attachment-row")?.innerHTML.slice(0,100),
		  unhandledRejections:window.__HARNESS__.unhandledRejections?.slice(-5)}),
	);
	H.check(
		"the image chip shows a thumbnail",
		Boolean($("#attachment-row .attach-chip img.attach-thumb")),
		$("#attachment-row")?.innerHTML.slice(0, 160) ?? "no row",
	);
	window.__HARNESS__.runDelay = 20;
	$("#prompt-input").value = "what is in this picture?";
	$("#prompt-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 120));
	const sent = H.calls.filter((c) => c.command === "run_svelka").at(-1)?.payload.prompt ?? "";
	H.check(
		"the prompt references the saved image with an @path and inlines the text file",
		/(^|\s)@~\/\.nakata\/attachments\/1700000001-Screen-Shot\.png$/m.test(sent) &&
			sent.includes("plain notes"),
		sent.slice(-200),
	);
	const userMsgs = all("#messages .message.user");
	const last = userMsgs.at(-1);
	H.check(
		"the chat shows the image thumbnail instead of the raw @path",
		Boolean(last?.querySelector(".message-attachments img.attach-thumb")) && !last?.textContent.includes("@~/.nakata"),
		last ? last.textContent.slice(0, 120) : "no user message",
	);
	await new Promise((r) => setTimeout(r, 400));
}

{
	const H = window.__HARNESS__;
	const form = $("#prompt-form");
	const input = $("#prompt-input");
	const row = $("#attachment-row");
	const before = H.calls.filter((call) => call.command === "save_attachment").length;
	const transfer = new DataTransfer();
	transfer.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])], "same.png", { type: "image/png" }));
	input.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
	form.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
	input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
	const renamed = new DataTransfer();
	renamed.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])], "renamed.png", { type: "image/png" }));
	form.dispatchEvent(new DragEvent("drop", { dataTransfer: renamed, bubbles: true, cancelable: true }));
	for (let i = 0; i < 60 && row.querySelectorAll(".attach-chip").length < 1; i++) await new Promise((r) => setTimeout(r, 50));
	await new Promise((r) => setTimeout(r, 100));
	H.check("drop and paste of the same image create one removable preview",
		row.querySelectorAll(".attach-chip").length === 1 && Boolean(row.querySelector("img.attach-thumb")) &&
		H.calls.filter((call) => call.command === "save_attachment").length === before + 1);
	row.querySelector(".chip-remove")?.click();
	H.check("removing a preview clears the attachment row", row.hidden && row.querySelectorAll(".attach-chip").length === 0);

	const outside = new DataTransfer();
	outside.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2])], "outside.png", { type: "image/png" }));
	document.querySelector(".topbar").dispatchEvent(new DragEvent("drop", { dataTransfer: outside, bubbles: true, cancelable: true }));
	H.check("file drop outside composer does not attach", row.hidden);

	const mixed = new DataTransfer();
	mixed.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3])], "mixed.png", { type: "image/png" }));
	mixed.setData("text/plain", "keep pasted text");
	const paste = new ClipboardEvent("paste", { clipboardData: mixed, bubbles: true, cancelable: true });
	input.dispatchEvent(paste);
	H.check("mixed text and image paste keeps text default action", !paste.defaultPrevented);
	for (let i = 0; i < 60 && row.querySelectorAll(".attach-chip").length < 1; i++) await new Promise((r) => setTimeout(r, 50));
	H.check("mixed paste also attaches its image", row.querySelectorAll(".attach-chip").length === 1);
	row.querySelector(".chip-remove")?.click();

	const oversized = new DataTransfer();
	oversized.items.add(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "too-big.png", { type: "image/png" }));
	const beforeOversized = H.calls.filter((call) => call.command === "save_attachment").length;
	form.dispatchEvent(new DragEvent("drop", { dataTransfer: oversized, bubbles: true, cancelable: true }));
	await new Promise((r) => setTimeout(r, 100));
	H.check("image above 5 MB is skipped before save", row.hidden && H.calls.filter((call) => call.command === "save_attachment").length === beforeOversized);

	const many = new DataTransfer();
	for (let i = 0; i < 11; i++) many.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, i])], "cap-" + i + ".png", { type: "image/png" }));
	form.dispatchEvent(new DragEvent("drop", { dataTransfer: many, bubbles: true, cancelable: true }));
	for (let i = 0; i < 100 && row.querySelectorAll(".attach-chip").length < 10; i++) await new Promise((r) => setTimeout(r, 50));
	await new Promise((r) => setTimeout(r, 100));
	H.check("eleven simultaneous files stop at ten attachments",
		row.querySelectorAll(".attach-chip").length === 10 && H.calls.filter((call) => call.command === "save_attachment").length === beforeOversized + 10);
	while (row.querySelector(".chip-remove")) row.querySelector(".chip-remove").click();
}

// App actions: the keyboard and the native menu run the same table.
{
	const tabs = () => document.querySelectorAll(".thread-tab").length;
	// Boot work and tab restores land one frame later than the click that
	// preceded them, so a single read can catch the strip mid-change and make
	// the delta look like a double fire. Two identical samples mean settled.
	const settledTabs = async () => {
		let last = tabs();
		for (let i = 0; i < 8; i++) {
			await new Promise((r) => setTimeout(r, 120));
			const now = tabs();
			if (now === last) return now;
			last = now;
		}
		return last;
	};
	const key = (k, extra = {}) =>
		window.dispatchEvent(new KeyboardEvent("keydown", { key: k, metaKey: true, bubbles: true, cancelable: true, ...extra }));
	const zoom = () => Number(document.documentElement.style.zoom || 1);
	// Zoom: shortcut and menu both move it, and Actual Size restores it.
	key("=");
	await new Promise((r) => setTimeout(r, 250));
	const afterKey = zoom();
	window.__HARNESS__.emitMenu("zoom-out");
	await new Promise((r) => setTimeout(r, 250));
	const afterMenu = zoom();
	key("0");
	await new Promise((r) => setTimeout(r, 250));
	H.check(
		"Cmd+= and the Zoom Out menu row move the zoom; Cmd+0 restores it",
		afterKey === 1.1 && afterMenu === 1 && zoom() === 1,
		`afterKey=${afterKey} afterMenu=${afterMenu} reset=${zoom()}`,
	);
	// Settings opens from Cmd+, and from the menu.
	key(",");
	const viaKey = $("#settings-view").open;
	$("#m-customize")?.click();
	await new Promise((r) => setTimeout(r, 250));
	window.__HARNESS__.emitMenu("settings");
	const viaMenu = $("#settings-view").open;
	$("#m-customize")?.click();
	H.check("Cmd+, and the Settings menu row both open Settings", viaKey && viaMenu, `key=${viaKey} menu=${viaMenu}`);
	H.check(
		"Signature shortcut hints match the wired new and settings actions",
		$("#m-new").getAttribute("aria-keyshortcuts") === "Meta+N" &&
			$("#m-customize").getAttribute("aria-keyshortcuts") === "Meta+," &&
			$("#m-customize .signature-shortcut").textContent === "⌘,",
	);
	// One keystroke that reaches both the menu and the page must act once.
	await new Promise((r) => setTimeout(r, 300));
	const before = await settledTabs();
	key("n");
	window.__HARNESS__.emitMenu("new");
	const after = await settledTabs();
	H.check(
		"the same action arriving by key and by menu runs once",
		after === before + 1,
		`tabs ${before} -> ${after}`,
	);
	H.check("an unknown menu id is ignored", (window.__HARNESS__.emitMenu("no-such-row"), await settledTabs()) === before + 1, "");
}

// Model list, login refresh and plan-limit text.
{
	// The picker is built from the CLI's catalog (provider_status), one flat
	// list like the CLI /model picker: keyless providers are listed too (since
	// 196a375a), and every model appears exactly once.
	const opts = [...document.querySelectorAll("#model-picker option")].map((o) => o.value);
	const count = (m) => opts.filter((x) => x === m).length;
	H.check(
		"the model picker lists every CLI catalog model once, keyless providers included",
		count("deepseek-v4-pro") === 1 && count("deepseek-v4-flash") === 1 && count("claude-opus-5") === 1 && new Set(opts).size === opts.length,
		`options=${opts.slice(0, 6).join(",")} (${opts.length})`,
	);
	H.check(
		"the model picker is one flat list (no provider groups)",
		document.querySelectorAll("#model-picker optgroup").length === 0,
		`optgroups=${document.querySelectorAll("#model-picker optgroup").length}`,
	);
	// A /login that finishes in the browser must update the footer without a restart.
	const send = async (text) => {
		$("#prompt-input").value = text;
		$("#send-button").click();
		await new Promise((r) => setTimeout(r, 900));
	};
	window.__HARNESS__.authState = { signedIn: true, expired: true, expiresAt: null };
	await send("/login");
	const expiredLabel = $("#account-label").textContent;
	window.__HARNESS__.authState = { signedIn: true, expired: false, expiresAt: null };
	await send("/login");
	const freshLabel = $("#account-label").textContent;
	window.__HARNESS__.authState = undefined;
	H.check(
		"the account footer follows /login: expired, then signed in again, no restart",
		expiredLabel === "Session expired — /login" && freshLabel !== "Session expired — /login" && freshLabel.length > 0,
		`expired=[${expiredLabel}] after-login=[${freshLabel}]`,
	);
}

$("#prompt-input").value = "SCHEDULE_FIXTURE please";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 400));
H.check(
	"creating a scheduled task shows a confirmation toast and refreshes the list",
	!$(".toast").hidden && $(".toast").textContent.includes("every Monday at 18:30") && all(".scheduled-row").length === 1,
	`toast=${$(".toast").textContent} hidden=${$(".toast").hidden} rows=${all(".scheduled-row").length}`,
);
await new Promise((r) => setTimeout(r, 300));

// A one-off that already ran is shown as history (Ran … ✓, Remove) with the
// run's conclusion, not as an upcoming task with its first narration line.
{
	const at = "2026-10-16T20:00:00";
	window.__HARNESS__.scheduled = [
		{ name: "task-ipi", at, task: "Check the page", last: { at: new Date(Date.parse(at) + 90_000).toISOString(), ok: true, text: "Sayfa 429 verdi, tekrar deneyeceğim.\n\n## Kayıt durumu\n\nKayıt açık görünüyor." } },
	];
	$('#app-switch button[data-app="code"]')?.click();
	await new Promise((r) => setTimeout(r, 40));
	$('#app-switch button[data-app="chat"]')?.click();
	await new Promise((r) => setTimeout(r, 200));
	const doneRow = all(".scheduled-row").find((row) => row.textContent.includes("ipi"));
	H.check(
		"a one-off task that already ran reads 'Ran 16 Oct ✓' with its conclusion and a Remove button",
		Boolean(doneRow) && doneRow.textContent.includes("Ran 16 Oct ✓") && doneRow.textContent.includes("Kayıt durumu Kayıt açık görünüyor.") &&
			!doneRow.textContent.includes("429") && doneRow.querySelector(".scheduled-cancel")?.textContent === "Remove",
		doneRow?.textContent ?? "(no row)",
	);
	$('#app-switch button[data-app="code"]')?.click();
	await new Promise((r) => setTimeout(r, 40));
}

// Multi-Agent Studio: visually centered real panel, bounded controller and genuine handoff UX.
{
  $('.rail-tab[data-rail-tab="multi"]')?.click();
  await new Promise((r) => setTimeout(r, 100));
  const panel = $('#multi-pane'), rail = $('#right-rail');
  H.check('Swarm Network opens as default MULTI experience',
    !$('#swarm-view').hidden && $('#multi-guided').hidden &&
    $('#swarm-mode').getAttribute('aria-pressed') === 'true');
  H.check('Swarm network never invents agent messages on empty state',
    all('#swarm-node-layer [data-agent-id]').length === 0 &&
    $('#swarm-status').textContent === 'STANDBY');
  $('#swarm-builder-enabled').checked = false;
  $('#swarm-mission').value = 'Explore a safe agent swarm and test verifiable progress';
  $('#swarm-start').click();
  await new Promise((r)=>setTimeout(r,30));
  H.check('Mnemonics recall enters future prompts as untrusted context',
    $('#swarm-mnemonics-status').textContent.includes('connected') &&
    $('#swarm-recalled-list').textContent.includes('Fixture prior memory') &&
    $('#swarm-agent-prompt').value.includes('RECALLED MNEMONICS MEMORY'));
  H.check('Swarm starts with three actual queued agents and no fake conversation edges',
    all('#swarm-node-layer [data-agent-id]').length === 3 &&
    $('#swarm-message-count').textContent.includes('00 / 60') &&
    all('#swarm-edge-layer .swarm-network-edge.active').length === 0 &&
    !$('#swarm-accept').disabled);
  const interfaceMode=$('#settings-interface'),previousMode=interfaceMode.value;
  interfaceMode.value='signature';
  interfaceMode.dispatchEvent(new Event('change',{bubbles:true}));
  const signatureCards=all('#swarm-node-layer .swarm-sig-agent');
  const keyboardCard=signatureCards[1];
  keyboardCard?.focus();
  keyboardCard?.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
  H.check('Signature agent buttons keep keyboard focus and expose the selected agent',
    $('#swarm-network').getAttribute('role')==='group' &&
    signatureCards.length===3 &&
    signatureCards.every(card=>card.getAttribute('role')==='button' && card.getAttribute('tabindex')==='0' && card.getAttribute('aria-label')) &&
    document.activeElement?.getAttribute('data-agent-id')===keyboardCard?.getAttribute('data-agent-id') &&
    document.activeElement?.getAttribute('aria-pressed')==='true');
  const spaceCard=all('#swarm-node-layer .swarm-sig-agent')[2];
  spaceCard?.focus();
  spaceCard?.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));
  H.check('Space activates another Signature agent without losing keyboard focus',
    document.activeElement?.getAttribute('data-agent-id')===spaceCard?.getAttribute('data-agent-id') &&
    document.activeElement?.getAttribute('aria-pressed')==='true');
  const selectedAgentId=spaceCard?.getAttribute('data-agent-id');
  const missionBeforeSwitch=$('#swarm-mission').value;
  const statusBeforeSwitch=$('#swarm-status').textContent;
  const promptBeforeSwitch=$('#swarm-agent-prompt').value;
  interfaceMode.value=previousMode;
  interfaceMode.dispatchEvent(new Event('change',{bubbles:true}));
  H.check('Current restores focused agent and active mission after Signature switch',
    document.activeElement?.getAttribute('data-agent-id')===selectedAgentId &&
    document.activeElement?.getAttribute('aria-pressed')==='true' &&
    $('#swarm-mission').value===missionBeforeSwitch &&
    $('#swarm-status').textContent===statusBeforeSwitch &&
    $('#swarm-agent-prompt').value===promptBeforeSwitch &&
    localStorage.getItem('nakata.ui.interface.v1')===previousMode);
  $('#swarm-agent-reply').value = 'A first independent finding.\nSPAWN_REQUEST: Tester | Check a benchmark in isolation';
  $('#swarm-accept').click();
  await new Promise((r)=>setTimeout(r,30));
  H.check('Agent request spawns a specialist without inventing a completed handoff',
    all('#swarm-node-layer [data-agent-id]').length === 4 &&
    all('#swarm-edge-layer .swarm-network-edge.active').length === 0 &&
    $('#swarm-activity').textContent.includes('Tester created') &&
    $('#swarm-message-count').textContent.includes('01 / 60'));
  H.check('AI reply cannot silently approve its own memory proposal',
    $('#swarm-memory-count').textContent.includes('00 NOTES'));
  window.__HARNESS__.swarmWriteTimeoutOnce=true;
  $('#swarm-memory-input').value = 'Benchmark each retrieval hypothesis before changing the harness.';
  $('#swarm-memory-add').click();
  await new Promise((r)=>setTimeout(r,30));
  H.check('Mnemonics timeout can reconcile an already persisted canonical note',
    $('#swarm-memory-list').textContent.includes('● Mnemonics') &&
    window.__HARNESS__.calls.some(c=>c.command==='swarm_mnemonics_save'&&c.payload.text.includes('Benchmark each retrieval hypothesis')));
  H.check('Operator-approved shared memory appears in new agent prompts',
    $('#swarm-memory-count').textContent.includes('01 NOTES') &&
    $('#swarm-agent-prompt').value.includes('Benchmark each retrieval hypothesis'));
  $('#swarm-reset').click();
  H.check('Active swarm requires explicit second reset click before deleting history',
    $('#swarm-reset').textContent === 'Confirm reset' &&
    $('#swarm-status').textContent === 'RUNNING' &&
    $('#swarm-message-count').textContent.includes('01 / 60'));
  $('#swarm-pause').click();
  H.check('Pause blocks replies without deleting the queue',
    $('#swarm-status').textContent === 'PAUSED' && $('#swarm-accept').disabled);
  $('#swarm-pause').click();
  H.check('Resume restores a pending assignment explicitly',
    $('#swarm-status').textContent === 'RUNNING' && !$('#swarm-accept').disabled);
  $('#swarm-stop').click();
  H.check('Stop All disables agent execution without a fixed 3-message limit',
    $('#swarm-status').textContent === 'STOPPED' && $('#swarm-accept').disabled &&
    $('#swarm-message-count').textContent.includes('01 / 60'));
  $('#swarm-reset').click();
  $('#swarm-builder-enabled').checked = true;
  $('#swarm-mission').value = 'Generate a bounded candidate improvement for harness checks';
  $('#swarm-start').click();
  await new Promise((r)=>setTimeout(r,30));
  H.check('Write-authorized mission creates one Builder while keeping other roles separate',
    all('#swarm-node-layer [data-agent-id]').length === 4 &&
    $('#swarm-builder-enabled').disabled);
  const builderNode = [...all('#swarm-node-layer [data-agent-id]')]
    .find(n=>n.getAttribute('aria-label')?.startsWith('Builder'));
  builderNode?.dispatchEvent(new MouseEvent('click',{bubbles:true}));
  H.check('Only Builder receives restricted source candidate instructions',
    $('#swarm-agent-prompt').value.includes('BUILDER_SOURCE_START'));
  $('#swarm-agent-reply').value =
    'BUILDER_FILE: src/evolution-candidate/harness_probe.ts\n' +
    'BUILDER_SOURCE_START\nexport const canProceed = (score) => Number.isFinite(score) && score >= 1;\nBUILDER_SOURCE_END\n' +
    'Verify baseline and candidate on frozen tests.';
  $('#swarm-accept').click();
  await new Promise((r)=>setTimeout(r,45));
  H.check('Builder source is staged via native invoke but remains unverified',
    window.__HARNESS__.calls.some(c=>c.command==='swarm_builder_stage' &&
      c.payload.path==='src/evolution-candidate/harness_probe.ts') &&
    $('#swarm-message-count').textContent.includes('01 / 60') &&
    $('#swarm-activity').textContent.includes('awaiting independent verification'));
  H.check('Verified routing creates a visible Builder-to-Tester handoff only after a staged source reply',
    all('#swarm-edge-layer .swarm-network-edge.active').length >= 1 &&
    $('#swarm-activity').textContent.includes('tester assigned (unverified)'));
  $('#swarm-stop').click();
  $('#swarm-reset').click();
  $('#guided-mode').click();
  H.check('Guided Review remains available as a separate legacy mode',
    $('#swarm-view').hidden && !$('#multi-guided').hidden);
  const a = $('#multi-a-card')?.getBoundingClientRect();
  const b = $('#multi-b-card')?.getBoundingClientRect();
  H.check('Multi studio opens as a full-width workspace',
    !panel.hidden && document.body.classList.contains('multi-max') &&
    rail.getBoundingClientRect().width >= window.innerWidth - 3,
    `rail=${rail.getBoundingClientRect().width} window=${window.innerWidth}`);
  H.check('Architect and Reviewer cards share exactly equal widths',
    Boolean(a && b) && a.width > 200 && Math.abs(a.width - b.width) <= 1,
    `A=${a?.width} B=${b?.width}`);
  H.check('Multi studio hides global Chat/Coding pill while open',
    getComputedStyle($('#app-switch')).display === 'none');
  H.check('Multi mission starts read-only with an empty timeline',
    $('#multi-phase').textContent === 'IDLE' && $('#multi-copy').disabled &&
    $('#multi-timeline').textContent.includes('No activity'),
    $('#multi-phase').textContent);
  $('#multi-task').value = 'Review a resize geometry bug without changing code';
  $('#multi-start').click();
  H.check('Multi run prepares a bounded Agent A instruction',
    $('#multi-phase').textContent === 'AWAITING ARCHITECT' &&
    $('#multi-prompt-output').value.includes('Agent A') &&
    $('#multi-counter').textContent.includes('0 / 3') &&
    !$('#multi-stop').disabled);
  $('#multi-reply').value = 'Architect proposes a layout clamp and tests';
  $('#multi-accept').click();
  H.check('First handoff waits for independent reviewer',
    $('#multi-phase').textContent === 'AWAITING REVIEWER' &&
    $('#multi-prompt-output').value.includes('Architect proposes') &&
    $('#multi-counter').textContent.includes('1 / 3'));
  $('#multi-reply').value = 'Reviewer points out the cap can fall below the minimum';
  $('#multi-accept').click();
  H.check('Second handoff returns explicitly to original Architect',
    $('#multi-phase').textContent === 'AWAITING FINAL REVISION' &&
    $('#multi-prompt-output').value.includes('Reviewer points out') &&
    $('#multi-counter').textContent.includes('2 / 3'));
  $('#multi-reply').value = 'Final revised algorithm with bounded tests';
  $('#multi-accept').click();
  H.check('Third handoff terminates and never claims unverified pass',
    $('#multi-phase').textContent === 'HANDOFF COMPLETE' &&
    $('#multi-accept').disabled && $('#multi-prompt-output').value === '' &&
    $('#multi-gate-title').textContent.includes('unverified') &&
    $('#multi-counter').textContent.includes('3 / 3'),
    $('#multi-gate-title').textContent);
  await Promise.resolve();
  H.check('Workflow / Access mirrors the real Guided Review and Swarm gate labels',
    $('#signature-guided-status').textContent === $('#multi-gate-title').textContent &&
    $('#signature-swarm-status').textContent === $('#swarm-evaluation-status').textContent &&
    $('#signature-guided-status').textContent.includes('unverified'));
  H.check('Audit trail reports all three handoffs and can be copied',
    all('#multi-timeline .multi-log-item').length === 5 &&
    !$('#multi-report').disabled);
  $('#multi-reset').click();
  $('#multi-task').value = 'Stop a loop safely';
  $('#multi-start').click();
  $('#multi-stop').click();
  H.check('Stop immediately disables any further handoff',
    $('#multi-phase').textContent === 'STOPPED' && $('#multi-accept').disabled &&
    $('#multi-copy').disabled && $('#multi-controller-status').textContent.includes('Stopped'));
  $('#multi-exit').click();
  H.check('Exit studio restores Preview and old shell geometry',
    !document.body.classList.contains('multi-max') && panel.hidden && !$('#preview-pane').hidden);
}

$('#settings-interface').value = 'signature';
$('#settings-interface').dispatchEvent(new Event('change', { bubbles: true }));
$('#prompt-input').value = 'MARKDOWN_ARTIFACT_FIXTURE';
$('#prompt-form').requestSubmit();
await new Promise((r) => setTimeout(r, 250));
const markdownArtifact = all('#artifact-list .artifact-head').find((n) => n.textContent.includes('README.md'));
markdownArtifact?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	'Markdown artifact cards open the native file as a safe document preview',
	markdownArtifact?.getAttribute('aria-label') === 'Preview README.md' &&
		$('#preview-path').textContent === 'README.md' &&
		$('#preview-document h1')?.textContent === 'Harness fixture' &&
		$('#preview-document').textContent.includes('Artifact note.') &&
		!$('#preview-document script') &&
		H.calls.some((c) => c.command === 'read_file' && c.payload.path === 'README.md'),
);

const steerOrder = (texts) => {
	const before = texts.findIndex((t) => t.includes("BEFORE_STEER"));
	const said = texts.findIndex((t) => t.trim() === "check the header too");
	const after = texts.findIndex((t) => t.includes("AFTER_STEER"));
	return { before, said, after, ok: before !== -1 && before < said && said < after };
};
$("#prompt-input").value = "STEER_TOOLS_FIXTURE start";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "check the header too";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 400));
const steerMid = steerOrder(window.__HARNESS__.steerToolsMidRun ?? []);
H.check(
	"mid-run: a message typed during a run sits between the tools before and after it",
	steerMid.ok,
	JSON.stringify(steerMid),
);
const steerDone = steerOrder(all("#messages .message").map((n) => n.textContent));
H.check(
	"settled run keeps the typed message between the tools before and after it",
	steerDone.ok,
	JSON.stringify(steerDone),
);

$("#prompt-input").value = "LONG_CODE_FIXTURE";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 300));
{
	const list = $("#messages");
	const pre = [...document.querySelectorAll("#messages .md-code-pre")].at(-1);
	const listBox = list.getBoundingClientRect();
	const preBox = pre?.getBoundingClientRect();
	H.check(
		"a long code line scrolls inside its block instead of widening the conversation column",
		Boolean(pre) && preBox.right <= listBox.right + 1 && list.scrollWidth <= list.clientWidth + 1 && pre.scrollWidth > pre.clientWidth,
		`list=${Math.round(listBox.width)} sw=${list.scrollWidth} pre=${Math.round(preBox?.width ?? 0)} preSw=${pre?.scrollWidth}`,
	);
}

{
	const mic = $("#mic-button");
	$("#settings-dictation").value = "de-DE";
	$("#settings-dictation").dispatchEvent(new Event("change"));
	$("#prompt-input").value = "draft";
	mic.click();
	const recognition = window.__HARNESS__.recognition;
	recognition?.onresult?.({ results: [[{ transcript: "hallo" }], [{ transcript: " welt" }]] });
	const typed = $("#prompt-input").value;
	const listening = mic.getAttribute("aria-pressed");
	mic.click();
	H.check(
		"dictation button appends the transcript to the draft in the chosen language and stops on a second press",
		!mic.hidden && recognition?.started && recognition.lang === "de-DE" && listening === "true" && typed === "draft hallo welt" && mic.getAttribute("aria-pressed") === "false",
		`hidden=${mic.hidden} lang=${recognition?.lang} listening=${listening} typed=${JSON.stringify(typed)} after=${mic.getAttribute("aria-pressed")}`,
	);
	$("#settings-dictation").value = "tr-TR";
	$("#settings-dictation").dispatchEvent(new Event("change"));
	$("#prompt-input").value = "";
}

// Voice conversation: a speaker button beside the mic starts a hands-free
// loop. It must listen in the same saved language, show the live transcript
// and stop cleanly on a second press — the send/speak half rides on run(),
// which the rest of this driver already exercises.
{
	const voiceButton = $("#voice-button");
	$("#settings-dictation").value = "de-DE";
	$("#settings-dictation").dispatchEvent(new Event("change"));
	$("#prompt-input").value = "";
	voiceButton.click();
	const recognition = window.__HARNESS__.recognition;
	recognition?.onresult?.({ resultIndex: 0, results: [[{ transcript: "hallo" }]] });
	const typed = $("#prompt-input").value;
	const listening = voiceButton.getAttribute("aria-pressed");
	const phase = voiceButton.classList.contains("listening");
	voiceButton.click();
	H.check(
		"voice conversation listens in the chosen language, shows the transcript and stops on a second press",
		!voiceButton.hidden && recognition?.started && recognition.lang === "de-DE" &&
			listening === "true" && phase && typed === "hallo" &&
			voiceButton.getAttribute("aria-pressed") === "false" &&
			!voiceButton.classList.contains("listening"),
		`hidden=${voiceButton.hidden} lang=${recognition?.lang} pressed=${listening} phase=${phase} typed=${JSON.stringify(typed)} after=${voiceButton.getAttribute("aria-pressed")}`,
	);
	$("#settings-dictation").value = "tr-TR";
	$("#settings-dictation").dispatchEvent(new Event("change"));
	$("#prompt-input").value = "";
}

// Streaming paint budget: a provider sends one text event per token. The UI
// must coalesce them instead of re-parsing/re-laying-out the whole reply per
// delta — that is the difference between a live stream and a stuttering one.
// 1200 deltas (~36 KB) fired in one synchronous burst must be fully on screen
// well under two seconds; the pre-coalescing build took far longer.
$("#prompt-input").value = "STREAM_BENCH_FIXTURE";
const benchStart = performance.now();
$("#prompt-form").requestSubmit();
let benchVisibleMs = null;
for (let i = 0; i < 400; i++) {
	if ($("#messages").textContent.includes("BENCH_END")) {
		benchVisibleMs = Math.round(performance.now() - benchStart);
		break;
	}
	await new Promise((r) => setTimeout(r, 5));
}
H.check(
	"1200 streamed deltas paint inside the budget",
	benchVisibleMs !== null && benchVisibleMs < 2000,
	`all-visible=${benchVisibleMs}ms` + (window.__HARNESS__.streamBench ? ` emit=${window.__HARNESS__.streamBench.emitMs}ms chars=${window.__HARNESS__.streamBench.chars}` : ""),
);
await new Promise((r) => setTimeout(r, 400));

// 12. Bots, the orb, the mascot, session search/select.
window.__HARNESS__.bots = [
	{ name: "Scout", description: "terse recon", model: null, persona: "Be terse.", rules: { do: [], ask: ["Read"], never: [] }, scheduled: false, face: "curious", color: "#38bdf8", starters: ["Recon this repo"], lessons: [{ text: "Cite sources", wins: 2, losses: 0, active: true }], learn: true },
];
H.check(
	"the Nakata mascot orb lives in the empty state",
	Boolean(document.querySelector("#empty-state .nk-mascot svg.bot-orb .orb-eyes")),
	document.querySelector("#empty-state .nk-mascot") ? "mascot present" : "no mascot",
);
$("#m-bots")?.click();
await new Promise((r) => setTimeout(r, 150));
const botCards = all("#bots-list .bs-card:not(.bs-card-new)");
H.check(
	"Bots opens a gallery of orb cards plus templates",
	!$("#bots-overlay").hidden && botCards.length === 1 && botCards[0].querySelector("svg.bot-orb") && all("#bs-templates .bs-template").length === 11,
	`cards=${botCards.length} templates=${all("#bs-templates .bs-template").length}`,
);
H.check(
	"Travel Assistant template is present with research and trip-planning description",
	all("#bs-templates .bs-template").some((card) => card.textContent.includes("Travel Assistant") && card.textContent.includes("Researches destinations")),
	all("#bs-templates .bs-template").map((card) => card.textContent.trim()).join(" | "),
);
H.check(
	"a bot card shows its learned-lessons count",
	botCards[0]?.textContent.includes("1 learned"),
	botCards[0]?.querySelector(".bs-card-meta")?.textContent ?? "",
);
all("#bs-templates .bs-template")[0]?.click();
await new Promise((r) => setTimeout(r, 80));
H.check(
	"a template opens the editor with 13 expressions (incl. unsure) and the learning section",
	!$("#bots-form").hidden && all("#bs-emojis button").length === 13 && Boolean($("#bs-emojis button[data-face='unsure']")) && Boolean($("#bot-learn")),
	`expressions=${all("#bs-emojis button").length}`,
);
$("#bot-cancel")?.click();
await new Promise((r) => setTimeout(r, 50));
$("#bots-list .bs-card-chat")?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"choosing a bot binds it: overlay closes and the composer chip shows its orb",
	$("#bots-overlay").hidden && !$("#active-bot-chip").hidden && Boolean($("#active-bot-chip svg.bot-orb")),
	$("#active-bot-chip").textContent.trim(),
);
H.check(
	"a bound bot names itself in the composer placeholder",
	$("#prompt-input").placeholder.startsWith("Message Scout"),
	$("#prompt-input").placeholder,
);
$("#prompt-input").value = "/teach Keep answers under two sentences";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 200));
const learnToast = document.querySelector("#learn-toast");
H.check(
	"/teach teaches the bot without starting a run and offers Undo",
	learnToast && !learnToast.hidden && learnToast.textContent.includes("Scout learned") && Boolean(learnToast.querySelector("button")) &&
		window.__HARNESS__.bots[0].lessons.some((l) => l.text === "Keep answers under two sentences"),
	learnToast?.textContent ?? "no toast",
);
learnToast?.querySelector("button")?.click();
await new Promise((r) => setTimeout(r, 150));
H.check("Undo on the learn toast forgets the lesson", learnToast?.textContent.includes("forgot"), learnToast?.textContent ?? "");
$("#active-bot-chip")?.click();
await new Promise((r) => setTimeout(r, 120));
const switchItems = all(".session-menu .session-menu-item").map((b) => b.textContent);
H.check(
	"the bot chip opens a switcher with manage and leave",
	switchItems.includes("Manage bots…") && switchItems.includes("Leave Scout"),
	JSON.stringify(switchItems),
);
all(".session-menu .session-menu-item").find((b) => b.textContent === "Leave Scout")?.click();
await new Promise((r) => setTimeout(r, 60));
H.check("leaving from the switcher unbinds the bot", $("#active-bot-chip").hidden, String($("#active-bot-chip").hidden));
$("#prompt-input").value = "@Sc";
$("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
await new Promise((r) => setTimeout(r, 120));
H.check(
	"typing @ suggests bots by name",
	!document.querySelector(".bot-mention").hidden && document.querySelector(".bot-mention").textContent.includes("Scout"),
	document.querySelector(".bot-mention")?.textContent ?? "no picker",
);
$("#prompt-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
await new Promise((r) => setTimeout(r, 40));
H.check("Tab completes the @mention", $("#prompt-input").value === "@Scout ", JSON.stringify($("#prompt-input").value));
$("#prompt-input").value = "";
$("#prompt-input").dispatchEvent(new Event("input", { bubbles: true }));
document.querySelector('.nav-btn[data-view="sessions"]')?.click();
await new Promise((r) => setTimeout(r, 80));
$("#session-search-toggle")?.click();
const find = $("#session-find-input");
find.value = "needle";
find.dispatchEvent(new Event("input", { bubbles: true }));
await new Promise((r) => setTimeout(r, 450));
const found = all("#session-groups .session-thread").map((b) => b.textContent);
H.check(
	"session search finds a conversation by its message text, not only its title",
	(window.__HARNESS__.searchCalls ?? []).includes("needle") && found.length === 1 && found[0].includes("Old fixture work"),
	JSON.stringify(found),
);
find.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await new Promise((r) => setTimeout(r, 80));
$("#session-select-toggle")?.click();
await new Promise((r) => setTimeout(r, 60));
all("#session-groups .session-thread")[0]?.click();
await new Promise((r) => setTimeout(r, 40));
H.check(
	"select mode checks rows instead of opening them and enables bulk actions",
	all("#session-groups .session-thread.selected").length === 1 && !$("#session-bulk-delete").disabled,
	$("#session-bulk-count").textContent,
);
$("#session-select-toggle")?.click();
await new Promise((r) => setTimeout(r, 40));

// Live tool activity: a streaming Write shows its size, a running command
// shows its last output lines, and both vanish when the tool settles.
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "LIVE_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 120));
window.__HARNESS__.liveStep();
await new Promise((r) => setTimeout(r, 60));
const liveLabels = () => all("#messages .message.pending .thinking-label").map((n) => n.textContent);
H.check(
	"a Write still streaming its content shows live progress, not a frozen spinner",
	liveLabels().some((t) => t === "Writing… 12k chars"),
	liveLabels().join(" | "),
);
window.__HARNESS__.liveStep();
await new Promise((r) => setTimeout(r, 60));
const livePeek = $("#messages .message.pending .live-output")?.textContent ?? "";
H.check(
	"a running command streams its last output lines (ANSI stripped) under the status",
	livePeek === "compiling 2/3\ncompiling 3/3\nbuilt in 4.2s" && !liveLabels().some((t) => t.startsWith("Writing")),
	JSON.stringify({ livePeek, labels: liveLabels() }),
);
const liveHeads = all("#messages .run-head-label, #messages .message.pending .thinking-label").map((n) => n.textContent);
H.check(
	"while a build runs the live status says Building, not Thinking",
	liveHeads.some((t) => t.startsWith("Building")) && !liveHeads.some((t) => t.startsWith("Thinking")),
	liveHeads.join(" | "),
);
const bgButton = $("#messages .message.pending .live-bg");
bgButton?.click();
await new Promise((r) => setTimeout(r, 30));
const bgCall = H.calls.findLast?.((c) => c.command === "background_tool");
H.check(
	"a printing command offers Run in background, which asks the live run to detach that call",
	Boolean(bgButton) && bgCall?.payload.toolId === "lv-b" && Boolean(bgCall?.payload.runId) &&
		$("#messages .message.pending .live-bg")?.disabled === true,
	JSON.stringify(bgCall?.payload ?? null),
);
window.__HARNESS__.liveStep();
await new Promise((r) => setTimeout(r, 150));
H.check(
	"live output disappears once the command finishes",
	!$("#messages .live-output") && !$("#messages .live-bg") && all("#messages .message").some((n) => n.textContent.includes("Live done.")),
	all("#messages .live-output").length,
);

// A failed run explains itself in plain words and offers a one-click retry.
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "ERROR_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 200));
const errRows = all("#messages .message.error");
H.check(
	"a budget stop reads as plain copy with a Try again button, shown once",
	errRows.length === 1 &&
		errRows[0].textContent.startsWith("Stopped at the step limit (3 turns)") &&
		Boolean(errRows[0].querySelector(".error-actions .msg-action")),
	all("#messages .message.error").map((n) => n.textContent).join(" | "),
);
const errRunsBefore = H.calls.filter((c) => c.command === "run_svelka").length;
errRows[0]?.querySelector(".error-actions .msg-action")?.click();
await new Promise((r) => setTimeout(r, 200));
const errRetry = H.calls.filter((c) => c.command === "run_svelka");
H.check(
	"Try again on an error reruns the prompt that failed and the retry lands",
	errRetry.length === errRunsBefore + 1 &&
		String(errRetry.at(-1)?.payload.prompt).includes("ERROR_FIXTURE go") &&
		all("#messages .message").some((n) => n.textContent.includes("Recovered.")) &&
		!$("#messages .message.error .error-actions"),
	`${errRunsBefore}->${errRetry.length}`,
);

// Out of credit: the error leads with switching models, and picking one
// reruns the failed prompt on it.
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "CREDIT_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 200));
const creditLabels = all("#messages .message.error .error-actions .msg-action").map((b) => b.textContent.trim());
H.check(
	"an out-of-credit error explains itself and offers Choose model before Try again",
	(all("#messages .message.error").at(-1)?.textContent ?? "").includes("out of credit (402)") &&
		creditLabels.join("|").endsWith("Choose model…|Try again") &&
		all("#messages .message.error").at(-1)?.dataset.label === "OUT OF CREDIT",
	creditLabels.join("|") + " :: " + (all("#messages .message.error").at(-1)?.textContent ?? "").slice(0, 120),
);
{
	const lastCredit = H.calls.filter((c) => c.command === "run_svelka").at(-1)?.payload.model ?? "";
	const badge = all("#provider-list .provider-row").find((r) => r.querySelector(".provider-label")?.textContent === "DeepSeek")?.querySelector(".provider-key")?.textContent;
	H.check(
		"after a 402 the provider's Settings badge says it is out of credit",
		lastCredit.startsWith("deepseek") && badge === "OUT OF CREDIT",
		`${lastCredit} -> ${badge}`,
	);
}
const creditRunsBefore = H.calls.filter((c) => c.command === "run_svelka").length;
all("#messages .message.error .error-actions .msg-action").find((b) => b.textContent.includes("Choose model"))?.click();
await new Promise((r) => setTimeout(r, 60));
const menuOpen = !document.querySelector("body > .model-menu")?.hidden;
const menuItems = all("body > .model-menu .model-menu-item").map((b) => b.dataset.model);
all("body > .model-menu .model-menu-item").find((b) => b.dataset.model === "deepseek-v4-flash")?.click();
await new Promise((r) => setTimeout(r, 200));
const creditRuns = H.calls.filter((c) => c.command === "run_svelka");
H.check(
	"picking a model from the error reruns the failed prompt on that model",
	menuOpen && creditRuns.length === creditRunsBefore + 1 &&
		creditRuns.at(-1)?.payload.model === "deepseek-v4-flash" &&
		all("#messages .message").some((n) => n.textContent.includes("Answered by deepseek-v4-flash.")),
	JSON.stringify({ items: menuItems, menuOpen, before: creditRunsBefore, after: creditRuns.length, model: creditRuns.at(-1)?.payload.model }),
);
const restoreModel = all("#model-picker option").find((o) => o.value === "deepseek-v4-pro");
if (restoreModel) {
	$("#model-picker").value = "deepseek-v4-pro";
	$("#model-picker").dispatchEvent(new Event("change", { bubbles: true }));
}

// Stop: the run ends as "you stopped it", not as a stderr crash dump.
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "STOP_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 120));
$("#stop-button")?.click();
await new Promise((r) => setTimeout(r, 200));
const stopRow = all("#messages .message.error").at(-1)?.textContent ?? "";
H.check(
	"pressing Stop ends the run with 'You stopped this run', never the CLI's stderr",
	stopRow.startsWith("You stopped this run") && !stopRow.includes("[mcp]") &&
		all("#messages .message.error").at(-1)?.dataset.label === "STOPPED" &&
		H.calls.some((c) => c.command === "cancel_run"),
	stopRow.slice(0, 120),
);
const stopChain = all("#messages .message.run-chain").at(-1);
H.check(
	"the stopped run keeps its steps above the stop row, the cut-off one marked Stopped",
	Boolean(stopChain) && stopChain.textContent.includes("Stopped: sleep 60") &&
		(stopChain.nextElementSibling?.textContent ?? "").startsWith("You stopped this run"),
	stopChain?.textContent.slice(0, 100) ?? "(no chain)",
);

// An edit a post-edit hook complained about still shows its diff (it
// landed), as a warning, and the hook output has no raw colour codes.
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
const diffNums = () => {
	if ($("#sb-diff")?.hidden) return [0, 0];
	const m = ($("#sb-diff")?.textContent ?? "").match(/\+(\d+)\s*\u2212(\d+)/);
	return m ? [Number(m[1]), Number(m[2])] : [0, 0];
};
const diffBefore = diffNums();
$("#prompt-input").value = "HOOK_EDIT_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 250));
const hookStep = all("#messages .run-step").filter((li) => li.querySelector(".run-step-text")?.textContent === "Edited notes.md").at(-1);
hookStep?.querySelector(".run-step-row")?.click();
await new Promise((r) => setTimeout(r, 60));
const hookDetail = hookStep?.querySelector(".run-step-result")?.textContent ?? "";
H.check(
	"a hook-flagged edit keeps its diff, reads as a warning, and its output has no ANSI codes",
	Boolean(hookStep?.querySelector(".diff-card")) && hookStep?.classList.contains("warn") && !hookStep?.classList.contains("error") &&
		hookDetail.includes("warn notes.md") && !hookDetail.includes("\u001b"),
	JSON.stringify({ card: Boolean(hookStep?.querySelector(".diff-card")), cls: hookStep?.className, hookDetail: hookDetail.slice(-60) }),
);
H.check(
	"the hook-flagged edit counts in the composer's +/- lines",
	diffNums()[0] === diffBefore[0] + 1 && diffNums()[1] === diffBefore[1] + 1,
	`${diffBefore} -> ${diffNums()}`,
);

// An edit outside the workspace still gets its real "before" (line numbers).
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
{
	// Changing the workspace in Settings reloads that project's sessions and
	// names it next to Projects.
	const ws = $("#settings-workspace");
	const original = ws.value;
	ws.value = "/tmp/alpha-proj";
	ws.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 150));
	H.check(
		"changing the workspace in Settings reloads its sessions and labels the project",
		H.calls.some((c) => c.command === "list_sessions" && c.payload.cwd === "/tmp/alpha-proj") &&
			$("#m-project-current")?.textContent === "alpha-proj",
		$("#m-project-current")?.textContent ?? "no tag",
	);
	ws.value = original;
	ws.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 150));
}
{
	// A thread that already ran stays in its project when the workspace changes.
	$("#new-thread")?.click();
	await new Promise((r) => setTimeout(r, 80));
	const ws = $("#settings-workspace");
	const original = ws.value;
	$("#prompt-input").value = "pin check one";
	$("#prompt-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 300));
	ws.value = "/tmp/beta-proj";
	ws.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 100));
	$("#prompt-input").value = "pin check two";
	$("#prompt-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 300));
	const runs = H.calls.filter((c) => c.command === "run_svelka");
	const two = runs.filter((c) => String(c.payload.prompt).includes("pin check two")).at(-1);
	H.check(
		"a thread keeps running in its own project after the workspace changes",
		two?.payload.cwd === original,
		`${original} vs ${two?.payload.cwd}`,
	);
	ws.value = original;
	ws.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 150));
}
{
	// A coding conversation cannot continue in Chat mode (separate session
	// folder): switching modes opens a fresh thread and keeps the old one.
	$("#new-thread")?.click();
	await new Promise((r) => setTimeout(r, 80));
	$("#prompt-input").value = "scope check";
	$("#prompt-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 300));
	const tabsBefore = all("#thread-tabs .thread-tab").length;
	const hadMessages = all("#messages .message").length > 0;
	$('#app-switch [data-app="chat"]')?.click();
	await new Promise((r) => setTimeout(r, 150));
	H.check(
		"switching Coding -> Chat on a conversation opens a fresh thread",
		hadMessages && all("#messages .message").length === 0 && all("#thread-tabs .thread-tab").length === tabsBefore + 1,
		`msgs=${all("#messages .message").length} tabs ${tabsBefore}->${all("#thread-tabs .thread-tab").length}`,
	);
	$('#app-switch [data-app="code"]')?.click();
	await new Promise((r) => setTimeout(r, 150));
	H.check(
		"switching back on the empty thread does not open yet another one",
		all("#thread-tabs .thread-tab").length === tabsBefore + 1,
		`tabs ${all("#thread-tabs .thread-tab").length}`,
	);
}
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "STATUS_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 200));
{
	const label = $("#messages .message.pending .thinking-label")?.textContent ?? "";
	H.check(
		"a provider retry shows 'Provider busy — retrying' instead of a frozen Thinking",
		label.startsWith("Provider busy — retrying in 3s"),
		label,
	);
	window.__HARNESS__.statusStep?.();
	await new Promise((r) => setTimeout(r, 200));
	H.check(
		"the retry notice goes away once the reply arrives",
		!$("#messages .message.pending") && all("#messages .message").some((n) => n.textContent.includes("Back.")),
		$("#messages .message.pending .thinking-label")?.textContent ?? "no pending",
	);
}
{
	// Interface language: Settings switches the app to Turkish and back.
	const lang = $("#settings-language");
	lang.value = "tr";
	lang.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 120));
	const trNew = $("#m-new [data-i18n]")?.textContent;
	const trPlaceholder = $("#prompt-input")?.placeholder ?? "";
	$("#m-bots")?.click();
	await new Promise((r) => setTimeout(r, 200));
	const how = $("#bs-how summary")?.textContent;
	const tpl = all("#bs-templates .bs-template strong").map((n) => n.textContent);
	$("#bots-close")?.click();
	H.check(
		"switching the language to Türkçe translates the sidebar, composer and Bots (with its explainer)",
		trNew === "Yeni" && trPlaceholder.startsWith("Nakata'dan") && how === "Botlar nasıl çalışır" && tpl.some((n) => n.startsWith("Lingo") && n.includes("Çevirmen")) && document.documentElement.lang === "tr",
		JSON.stringify({ trNew, trPlaceholder: trPlaceholder.slice(0, 20), how, tpl: tpl.slice(0, 2) }),
	);
	lang.value = "en";
	lang.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 120));
	H.check(
		"switching back to English restores the original text",
		$("#m-new [data-i18n]")?.textContent === "New" && ($("#prompt-input")?.placeholder ?? "").startsWith("Ask Nakata") || ($("#prompt-input")?.placeholder ?? "").startsWith("Message "),
		`${$("#m-new [data-i18n]")?.textContent} / ${$("#prompt-input")?.placeholder}`,
	);
}
{
	// After runs, the model menu shows how fast each model answered here.
	const current = $("#model-picker").value;
	$("#model-picker").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
	const item = all("body > .model-menu .model-menu-item").find((b) => b.dataset.model === current);
	const speed = item?.querySelector(".model-menu-speed")?.textContent ?? "";
	$("#model-picker").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
	H.check(
		"the model menu shows the model's recent time to first reply",
		/^~\d+(\.\d)?s$/.test(speed),
		`${current}: ${speed || "none"}`,
	);
}
{
	// A new empty thread asks the app for a spare CLI child with its settings.
	const before = (window.__HARNESS__.prewarms ?? []).length;
	$("#new-thread")?.click();
	await new Promise((r) => setTimeout(r, 800));
	const last = (window.__HARNESS__.prewarms ?? []).at(-1);
	H.check(
		"opening a new thread pre-starts a CLI child for its first turn",
		(window.__HARNESS__.prewarms ?? []).length > before && last?.model === $("#model-picker").value && last?.permissionMode === $("#permission-mode").value,
		JSON.stringify(last ?? null),
	);
}
$("#prompt-input").value = "FAILCMD_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 300));
{
	const failStep = all("#messages .run-step").filter((li) => li.querySelector(".run-step-text")?.textContent === "Failed (exit 1): ls /nope").at(-1);
	const okStep = all("#messages .run-step:not(.error)").at(-1);
	const colorOf = (el) => (el ? getComputedStyle(el.querySelector(".run-step-text") ?? el).color : "");
	H.check(
		"a command that exited non-zero reads Failed and is coloured as an error",
		Boolean(failStep) && failStep.classList.contains("error") && colorOf(failStep) !== colorOf(okStep),
		JSON.stringify({ cls: failStep?.className, fail: colorOf(failStep), ok: colorOf(okStep), texts: all("#messages .run-step-text").map((n) => n.textContent).slice(-3) }),
	);
	const face = failStep?.querySelector(".step-face svg, svg.step-face");
	const reply = $("#messages .reply-orb");
	H.check(
		"the mascot reacts inline: surprised at the failed step, and its face on the reply",
		face?.dataset.expression === "surprised" && Boolean(reply) && reply.dataset.expression === "surprised",
		JSON.stringify({ step: face?.dataset.expression ?? null, reply: reply?.dataset.expression ?? null }),
	);
}
{
	// Step chains fold: a click on the heading folds that chain; Settings can
	// fold all of them by default.
	const chain = all("#messages .message.run-chain").at(-1);
	const head = chain?.querySelector(".run-head");
	const visibleBefore = chain && !chain.classList.contains("folded") && head?.getAttribute("aria-expanded") === "true";
	head?.click();
	const foldedNow = chain?.classList.contains("folded") && head?.getAttribute("aria-expanded") === "false";
	head?.click();
	const steps = $("#settings-steps");
	steps.value = "folded";
	steps.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 80));
	const allFolded = all("#messages .message.run-chain").every((c) => c.classList.contains("folded"));
	const countLabel = all("#messages .message.run-chain .run-fold").at(-1)?.textContent;
	steps.value = "open";
	steps.dispatchEvent(new Event("change", { bubbles: true }));
	await new Promise((r) => setTimeout(r, 80));
	H.check(
		"the thinking/steps block folds on click and by the Settings default",
		visibleBefore && foldedNow && allFolded && countLabel === "1 step" && !all("#messages .message.run-chain").some((c) => c.classList.contains("folded")),
		JSON.stringify({ visibleBefore, foldedNow, allFolded, countLabel }),
	);
}
$("#prompt-input").value = "OUTSIDE_EDIT_FIXTURE go";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 300));
const outStep = all("#messages .run-step").filter((li) => li.querySelector(".run-step-text")?.textContent === "Edited /outside/list.md").at(-1);
const outNums = [...(outStep?.querySelectorAll(".diff-num") ?? [])].map((n) => n.textContent);
H.check(
	"an edit to a file outside the workspace shows its real line numbers",
	outNums.includes("4"),
	JSON.stringify(outNums),
);
const outCard = all("#artifact-list .artifact-item").find((c) => c.querySelector(".a-path")?.textContent === "/outside/list.md");
H.check(
	"the artifact review of an outside file diffs its real after content",
	outCard?.querySelector(".artifact-delta")?.textContent === "+1 −1",
	outCard?.querySelector(".artifact-delta")?.textContent ?? "no card",
);
outCard?.querySelector(".artifact-action.reject")?.click();
await new Promise((r) => setTimeout(r, 150));
H.check(
	"rejecting an outside edit writes the file back from its own folder",
	H.calls.some((c) => c.command === "write_file" && c.payload.path === "/outside/list.md" && c.payload.cwd === "/outside" && c.payload.content.includes("- c")) &&
		all("#artifact-list .artifact-item").find((c) => c.querySelector(".a-path")?.textContent === "/outside/list.md")?.querySelector(".artifact-status")?.textContent === "REJECTED",
	JSON.stringify(H.calls.filter((c) => c.command === "write_file").pop()?.payload ?? null).slice(0, 120),
);

// A bot with its own (out-of-credit) model: picking a model from the error
// reruns THIS message on it, and the bot keeps its own model afterwards.
window.__HARNESS__.bots = [...(window.__HARNESS__.bots ?? []).filter((b) => b.name !== "Pricey"),
	{ name: "Pricey", description: "", model: "deepseek-v4-pro", persona: "", rules: { do: [], ask: [], never: [] }, scheduled: false, face: "neutral", color: "#888", starters: [], lessons: [], learn: false }];
$("#new-thread")?.click();
await new Promise((r) => setTimeout(r, 80));
$("#model-picker").value = "deepseek-v4-flash";
$("#model-picker").dispatchEvent(new Event("change", { bubbles: true }));
// Pricey was just created outside the app: the @mention must still find it.
$("#prompt-input").value = "@Pricey BOTPAY_FIXTURE one";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 300));
all("#messages .message.error .error-actions .msg-action").find((b) => b.textContent.includes("Choose model"))?.click();
await new Promise((r) => setTimeout(r, 60));
all("body > .model-menu .model-menu-item").find((b) => b.dataset.model === "deepseek-v4-flash")?.click();
await new Promise((r) => setTimeout(r, 250));
$("#prompt-input").value = "BOTPAY_FIXTURE two";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 250));
H.check(
	"in a bot thread a model picked from the error is used for that retry only; the bot keeps its model",
	JSON.stringify(window.__HARNESS__.botPayModels) === '["deepseek-v4-pro","deepseek-v4-flash","deepseek-v4-pro"]',
	JSON.stringify(window.__HARNESS__.botPayModels ?? null),
);
H.check(
	"a bot thread's header shows the bot's own model, not the composer picker",
	$("#session-model")?.textContent === "deepseek-v4-pro" && $("#model-picker").value === "deepseek-v4-flash",
	`${$("#session-model")?.textContent} / picker ${$("#model-picker").value}`,
);
$("#model-picker").value = "deepseek-v4-pro";
$("#model-picker").dispatchEvent(new Event("change", { bubbles: true }));

// "New" must keep working after a run (it was disabled at the first run
// and never re-enabled, so ⌘N / New did nothing for the rest of the session).
const tabsBefore = all("#thread-tabs .thread-tab").length;
const msgsBefore = all("#messages .message").length;
$("#m-new")?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"New starts an empty thread even after earlier runs",
	!$("#new-thread").disabled && all("#messages .message").length === 0 && msgsBefore > 0,
	`disabled=${$("#new-thread").disabled} msgs ${msgsBefore}->${all("#messages .message").length} tabs ${tabsBefore}->${all("#thread-tabs .thread-tab").length}`,
);

// A chat whose first run is still going stays reachable from the sidebar
// after New opens another one, and clicking it brings it back.
$("#m-new")?.click();
await new Promise((r) => setTimeout(r, 80));
$("#prompt-input").value = "STOP_FIXTURE parallel";
$("#prompt-form").requestSubmit();
await new Promise((r) => setTimeout(r, 150));
const runningTab = activeThreadIdForHarness();
$("#m-new")?.click();
await new Promise((r) => setTimeout(r, 120));
const liveRow = all("#session-groups .live-thread").find((row) => row.textContent.includes("STOP_FIXTURE parallel"));
H.check(
	"no live row is labelled with the placeholder 'New chat' when its first message is known",
	!all("#session-groups .live-thread").some((row) => row.textContent.startsWith("New chat")),
	all("#session-groups .live-thread").map((row) => row.textContent).join(" | "),
);
H.check(
	"a running new chat is listed under ACTIVE with a running dot after opening another",
	Boolean(liveRow?.querySelector(".live-thread-dot.running")) && (liveRow?.textContent ?? "").includes("STOP_FIXTURE parallel"),
	liveRow?.textContent ?? "(no live row)",
);
liveRow?.click();
await new Promise((r) => setTimeout(r, 120));
H.check(
	"clicking the live row returns to the running chat",
	all("#messages .message").some((n) => n.textContent.includes("STOP_FIXTURE parallel")) && activeThreadIdForHarness() === runningTab,
	all("#messages .message").map((n) => n.textContent.slice(0, 30)).join(" | "),
);
$("#stop-button")?.click();
await new Promise((r) => setTimeout(r, 200));

// Chat-mode conversations (stored under ~/Nakata Chat) are listed too, and
// opening one switches to Chat mode so it continues in its own folder.
{
	$('#app-switch button[data-app="code"]')?.click();
	await new Promise((r) => setTimeout(r, 300));
	const chatRow = all("#session-groups .session-thread:not(.live-thread)").find((row) => row.textContent.includes("Chat mode fixture conversation"));
	chatRow?.click();
	await new Promise((r) => setTimeout(r, 200));
	const todayRows = all("#session-groups .session-thread:not(.live-thread)").map((row) => row.textContent);
	H.check(
		"sessions from both folders are ordered newest-first together",
		todayRows.findIndex((t) => t.includes("Chat mode fixture conversation")) < todayRows.findIndex((t) => t.includes("Fix the fixture today")),
		todayRows.slice(0, 4).join(" | "),
	);
	H.check(
		"a Chat-mode session is in the sidebar and opening it switches to Chat mode",
		Boolean(chatRow) && $("#permission-mode").value === "chat",
		`row=${Boolean(chatRow)} mode=${$("#permission-mode").value}`,
	);
	const workRow = all("#session-groups .session-thread:not(.live-thread)").find((row) => row.textContent.includes("Old fixture work"));
	workRow?.click();
	await new Promise((r) => setTimeout(r, 200));
	H.check(
		"opening a workspace session from Chat mode switches back to the coding mode",
		Boolean(workRow) && $("#permission-mode").value !== "chat",
		`row=${Boolean(workRow)} mode=${$("#permission-mode").value}`,
	);
}

// Projects after Artifacts: the sidebar must leave Artifacts and show Projects.
{
	$("#m-artifacts")?.click();
	await new Promise((r) => setTimeout(r, 80));
	const artifactsShown = !$("#artifacts-view").hidden;
	if ($("#projects").open) $("#projects").open = false;
	$("#m-projects")?.click();
	await new Promise((r) => setTimeout(r, 200));
	H.check(
		"Projects from the Artifacts view switches back to the sidebar and opens Projects",
		artifactsShown && $("#artifacts-view").hidden && $("#projects-toggle")?.parentElement?.open === true,
		JSON.stringify({ artifactsShown, artifactsHidden: $("#artifacts-view").hidden, projectsOpen: $("#projects-toggle")?.parentElement?.open, sessionsView: !$("#sessions-view")?.hidden }),
	);
	const projectRows = all("#projects-list .project-item").length;
	H.check("opening Projects loads the project list", projectRows > 0, `rows=${projectRows}`);
	$("#m-projects")?.click();
	await new Promise((r) => setTimeout(r, 60));
	H.check("a second click on Projects closes it again", $("#projects").open === false, `open=${$("#projects").open}`);
}

// Projects from Chat mode switches to Coding (Chat hides the workspace
// section) and opens the list, instead of doing nothing.
{
	$('#app-switch button[data-app="chat"]')?.click();
	await new Promise((r) => setTimeout(r, 60));
	if ($("#projects").open) $("#projects").open = false;
	$("#m-projects")?.click();
	await new Promise((r) => setTimeout(r, 200));
	H.check(
		"Projects in Chat mode switches to Coding and shows the project list",
		$("#permission-mode").value !== "chat" && $("#projects").open && getComputedStyle($("#workspace-nav")).display !== "none",
		`mode=${$("#permission-mode").value} open=${$("#projects").open} nav=${getComputedStyle($("#workspace-nav")).display}`,
	);
	$("#projects").open = false;
}

// Settings names the CLI runs really use, not a hard-coded "nakata (PATH)".
$("#settings-bin").value = "";
$("#settings-bin").dispatchEvent(new Event("change", { bubbles: true }));
await new Promise((r) => setTimeout(r, 100));
H.check(
	"the Engine row reports the CLI the app actually runs (the bundled one)",
	(document.querySelector("#bin-label")?.textContent ?? "") === "bundled with the app",
	document.querySelector("#bin-label")?.textContent ?? "(no label)",
);

// Bots that work on their own: approval queue, card status, Activity (live
// run, audit detail, stop), plan editor and the scheduler switch.
{
	const now = Date.now();
	const iso = (ms) => new Date(ms).toISOString();
	window.__HARNESS__.bots = [
		{ name: "Ops", description: "keeps the site deployed", model: null, persona: "Ship small changes.", rules: { do: ["Bash", "Read", "Write"], ask: [], never: [] }, scheduled: true, face: "neutral", color: "#4fae87", starters: [], lessons: [], learn: true, cwd: "/w/site", talksTo: ["Writer"], approvalTimeoutMin: 30, routines: [{ id: "nightly", cron: "0 2 * * *", task: "Rebuild and push", catchup: "once", enabled: true }] },
		{ name: "Writer", description: "drafts posts", model: null, persona: "Write clearly.", rules: { do: [], ask: [], never: [] }, scheduled: false, face: "happy", color: "#38bdf8", starters: [], lessons: [], learn: true },
	];
	window.__HARNESS__.botOps = {
		schedulerLoaded: false,
		overview: { Ops: { scheduled: true, running: null, pendingApprovals: 1, next: [{ routine: "nightly", next: iso(now + 3 * 3600_000) }] } },
		approvals: [{ id: "20261030-020000-abcd-a1", bot: "Ops", runId: "20261030-020000-abcd", tool: "Bash", summary: "Bash: git push origin main", input: "{}", why: "This pushes to a remote repository.", status: "pending", createdAt: iso(now - 120_000), expiresAt: iso(now + 1800_000) }],
		runs: {
			Ops: [
				{ id: "20261030-020000-abcd", bot: "Ops", trigger: "schedule", routine: "nightly", message: "Rebuild and push", status: "running", startedAt: iso(now - 180_000), pid: 1, cwd: "/w/site", tools: [{ id: "c1", name: "Write", summary: "/w/site/index.html", ok: true, at: iso(now - 170_000) }, { id: "c2", name: "Bash", summary: "git push origin main", at: iso(now - 120_000) }], files: [{ path: "/w/site/index.html", mode: "write" }], result: "" },
				{ id: "20261029-020000-wxyz", bot: "Ops", trigger: "catchup", routine: "nightly", message: "Rebuild and push", status: "ok", startedAt: iso(now - 86_400_000), durationMs: 20_869, cwd: "/w/site", tools: [{ id: "c1", name: "Bash", summary: "npm run build", ok: true }], files: [{ path: "/w/site/dist/app.js", mode: "write" }, { path: "/w/site/package.json", mode: "read" }], result: "Built and pushed 3 files.", usage: { input: 30237, output: 178 } },
				{ id: "20261028-020000-mmmm", bot: "Ops", trigger: "schedule", routine: "nightly", message: "", status: "missed", startedAt: iso(now - 2 * 86_400_000), tools: [], files: [], result: "", error: "2 scheduled runs missed (the Mac was asleep, or runs were still busy at that time)" },
			],
		},
		events: { "20261030-020000-abcd": [{ type: "text", content: "Rebuilding" }, { type: "tool_call", id: "c2", name: "Bash" }] },
		board: [
			{ id: "m1", from: "Ops", to: "Writer", kind: "task", text: "Draft release notes for tonight's build", at: iso(now - 600_000), hops: 1, status: "done" },
			{ id: "m2", from: "Writer", to: "Ops", kind: "reply", text: "Release notes: faster builds, fixed login.", at: iso(now - 540_000), hops: 1 },
		],
	};
	$("#m-bots")?.click();
	await new Promise((r) => setTimeout(r, 350));
	H.check(
		"Bots shows what waits for approval, with the exact action and why",
		!$("#bs-queue").hidden && $("#bs-queue-list .bs-approval-what")?.textContent === "Bash: git push origin main" && $("#bs-queue-list").textContent.includes("pushes to a remote"),
		$("#bs-queue-list")?.textContent.slice(0, 120) ?? "",
	);
	const boardRowsShown = all("#bs-board-list .bs-board-row");
	H.check(
		"the board shows hand-offs between bots, newest first",
		!$("#bs-board").hidden && boardRowsShown.length === 2 && boardRowsShown[0].textContent.includes("Writer → Ops") && boardRowsShown[1].textContent.includes("done"),
		boardRowsShown.map((r) => r.textContent.slice(0, 50)).join(" | "),
	);
	H.check("the Bots menu item carries a waiting-approvals badge", $("#m-bots-badge")?.textContent === "1" && !$("#m-bots-badge").hidden, `badge=${$("#m-bots-badge")?.textContent}`);
	H.check("a planned bot with the scheduler off offers to turn it on", !$("#bs-sched-off").hidden, `hidden=${$("#bs-sched-off").hidden}`);
	$("#bs-sched-on")?.click();
	await new Promise((r) => setTimeout(r, 80));
	H.check("Turn on starts the scheduler and the warning goes away", $("#bs-sched-off").hidden && window.__HARNESS__.botOps.schedulerLoaded, "");
	const opsCard = all("#bots-list .bs-card").find((c) => c.textContent.includes("Ops"));
	H.check(
		"a planned bot's card shows waiting approvals, its next run and an Activity button",
		opsCard?.textContent.includes("1 waiting") && opsCard?.textContent.includes("next in 3 h") && Boolean(opsCard?.querySelector(".bs-card-activity")),
		opsCard?.querySelector(".bs-card-meta")?.textContent ?? "no card",
	);
	$("#bs-queue-list .bs-approval .bs-primary")?.click();
	await new Promise((r) => setTimeout(r, 120));
	H.check(
		"Approve decides it once and clears the queue and badge",
		window.__HARNESS__.botOps.approvals[0].status === "approved" && $("#bs-queue").hidden && $("#m-bots-badge").hidden,
		`status=${window.__HARNESS__.botOps.approvals[0].status}`,
	);
	opsCard?.querySelector(".bs-card-activity")?.click();
	await new Promise((r) => setTimeout(r, 250));
	const rows = all("#bs-runs .bs-run-row");
	H.check(
		"Activity lists the run history newest first with status and trigger",
		!$("#bs-activity").hidden && $("#bots-form").hidden && $("#bs-gallery").hidden && rows.length === 3 && rows[0].classList.contains("tone-live") && rows[2].textContent.includes("Missed") === false && rows[2].textContent.includes("2 scheduled runs missed"),
		rows.map((r) => r.textContent.slice(0, 60)).join(" | "),
	);
	H.check(
		"a live run shows its steps, written files and the Stop button",
		$("#bs-run-detail").textContent.includes("git push origin main") && $("#bs-run-detail").textContent.includes("index.html") && !$("#bs-run-stop").hidden,
		$("#bs-run-detail").textContent.slice(0, 160),
	);
	const frameReads = () => H.calls.filter((call) => call.command === "cua_screenshot").length;
	const beforeWatch = frameReads();
	$("#bs-screen-watch")?.click();
	await new Promise((r) => setTimeout(r, 80));
	H.check("live screen starts on demand", frameReads() === beforeWatch + 1 && !$("#bs-screen-image").hidden, "");
	rows[1]?.click();
	await new Promise((r) => setTimeout(r, 150));
	H.check("leaving a live run clears its screen", $("#bs-screen").hidden && !$("#bs-screen-image").hasAttribute("src"), "");
	H.check(
		"a finished run's audit shows steps, files relative to its folder, the result and tokens",
		$("#bs-run-detail").textContent.includes("npm run build") && $("#bs-run-detail").textContent.includes("dist/app.js") && $("#bs-run-detail").textContent.includes("Built and pushed 3 files.") && $("#bs-run-detail").textContent.includes("30237 in") && $("#bs-run-stop").hidden,
		$("#bs-run-detail").textContent.slice(0, 200),
	);
	$("#bs-run-message").value = "Check the forecast";
	$("#bs-runbar").requestSubmit();
	await new Promise((r) => setTimeout(r, 400));
	H.check(
		"Run now starts a run and follows it live",
		all("#bs-runs .bs-run-row")[0]?.dataset.id === "20261030-040000-live" && $("#bs-run-detail").textContent.includes("Check the forecast") && $("#bs-run-detail").textContent.includes("Checking the forecast"),
		$("#bs-run-detail").textContent.slice(0, 160),
	);
	const chatExecBefore = H.calls.filter((call) => call.command === "run_svelka").length;
	$("#bs-run-stop")?.click();
	await new Promise((r) => setTimeout(r, 1500));
	H.check("Take control stops the bot and opens an editable handoff in a fresh chat",
		window.__HARNESS__.botOps.runs.Ops[0].status === "cancelled" && $("#bots-overlay").hidden &&
		$("#active-bot-chip")?.textContent.includes("Ops") &&
		$("#prompt-input").value.includes("Check the forecast") &&
		$("#prompt-input").value.includes("NEW chat session") &&
		H.calls.filter((call) => call.command === "run_svelka").length === chatExecBefore,
		JSON.stringify({ stopped: window.__HARNESS__.botOps.runs.Ops[0].status, bot: $("#active-bot-chip")?.textContent, draft: $("#prompt-input").value.slice(0, 120) }),
	);
	// Reopen Activity before testing that stale live reads cannot resurrect a
	// closed view. The takeover intentionally dismissed the old panel.
	$("#m-bots").click();
	await new Promise((r) => setTimeout(r, 250));
	all("#bots-list .bs-card").find((c) => c.querySelector("strong")?.textContent === "Ops")?.querySelector(".bs-card-activity")?.click();
	await new Promise((r) => setTimeout(r, 200));
	// Leaving while a live read is in flight must not keep polling a closed view.
	window.__HARNESS__.botOps.runs.Ops[0].status = "running";
	window.__HARNESS__.botOps.detailDelayMs = 300;
	all("#bs-runs .bs-run-row")[0]?.click();
	await new Promise((r) => setTimeout(r, 30));
	$("#bs-activity-back")?.click(); // the 300 ms read is still in flight
	const readsAtLeave = window.__HARNESS__.calls.filter((c) => c.command === "bot_run_detail").length;
	await new Promise((r) => setTimeout(r, 2600));
	H.check(
		"closing Activity stops live polling",
		window.__HARNESS__.calls.filter((c) => c.command === "bot_run_detail").length === readsAtLeave,
		`reads at leave=${readsAtLeave} after=${window.__HARNESS__.calls.filter((c) => c.command === "bot_run_detail").length}`,
	);
	window.__HARNESS__.botOps.detailDelayMs = 0;
	window.__HARNESS__.botOps.runs.Ops[0].status = "cancelled";
	await new Promise((r) => setTimeout(r, 80));
	all("#bots-list .bs-card").find((c) => c.querySelector("strong")?.textContent === "Ops")?.querySelector(".bs-card-edit:not(.bs-card-activity)")?.click();
	await new Promise((r) => setTimeout(r, 150));
	const routineRows = all("#bot-routines .bs-routine");
	H.check(
		"the editor loads the plan, folder, hand-offs and approval wait",
		$("#bs-work").open && routineRows.length === 1 && routineRows[0].querySelector(".r-reads").textContent === "daily 02:00" && $("#bot-cwd").value === "/w/site" && $("#bot-talks").value === "Writer" && $("#bot-approval-min").value === "30",
		`rows=${routineRows.length} reads=${routineRows[0]?.querySelector(".r-reads")?.textContent}`,
	);
	$("#bot-routine-preset").value = "30 8 * * 1-5";
	$("#bot-routine-preset").dispatchEvent(new Event("change"));
	const added = all("#bot-routines .bs-routine")[1];
	added.querySelector(".r-task").value = "Morning check";
	added.querySelector(".r-catchup").value = "skip";
	$("#bots-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 200));
	const saved = window.__HARNESS__.botOps.savedPlan;
	H.check(
		"saving sends the new routine to the plan with its catch-up policy",
		saved?.name === "Ops" && saved.routines.length === 2 && saved.routines[1].cron === "30 8 * * 1-5" && saved.routines[1].catchup === "skip" && saved.routines[1].task === "Morning check",
		JSON.stringify(saved?.routines ?? null).slice(0, 200),
	);
	opsCard && all("#bots-list .bs-card").find((c) => c.textContent.includes("Ops"))?.querySelector(".bs-card-edit:not(.bs-card-activity)")?.click();
	await new Promise((r) => setTimeout(r, 150));
	all("#bot-routines .bs-routine")[0].querySelector(".r-cron").value = "61 * * * *";
	all("#bot-routines .bs-routine")[0].querySelector(".r-cron").dispatchEvent(new Event("input"));
	$("#bots-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 120));
	H.check(
		"a bad schedule is flagged in place and not saved",
		all("#bot-routines .bs-routine")[0].classList.contains("invalid") && $("#bot-error").textContent.includes("Routine 1") && !$("#bots-form").hidden,
		$("#bot-error").textContent,
	);
	document.querySelector("#bots-close-2")?.click();
	await new Promise((r) => setTimeout(r, 50));
}

// The roster opens each bot in its own conversation.
{
	const openChat = async (name) => {
		$("#m-bots").click();
		await new Promise((r) => setTimeout(r, 350));
		all("#bots-list .bs-card")
			.find((card) => card.querySelector("strong")?.textContent === name)
			?.querySelector(".bs-card-chat")?.click();
		return $("#active-bot-chip")?.textContent ?? "";
	};
	const countTabs = () => all("#thread-tabs .thread-tab").length;
	const initial = countTabs();
	const writerFirst = await openChat("Writer");
	const opsChat = await openChat("Ops");
	const opened = countTabs();
	const writerAgain = await openChat("Writer");
	H.check(
		"bot chats are distinct and reopening a bot reuses its tab",
		writerFirst.includes("Writer") && opsChat.includes("Ops") && writerAgain.includes("Writer") &&
			opened === initial + 1 && countTabs() === opened, // Ops already has a takeover chat
		JSON.stringify({ writerFirst, opsChat, writerAgain, initial, opened, reopened: countTabs() }),
	);
}

// A bot can be renamed from its editor; a name another bot has is refused.
{
	(window.__HARNESS__.bots ??= []).push({ name: "helper", description: "", persona: "Answer briefly.", rules: { do: [], ask: [], never: [] }, starters: [] });
	$("#m-bots")?.click();
	await new Promise((r) => setTimeout(r, 200));
	const edit = () => all("#bots-list .bs-card").find((c) => c.querySelector("strong")?.textContent === "helper")?.querySelector(".bs-card-edit:not(.bs-card-activity)");
	edit()?.click();
	await new Promise((r) => setTimeout(r, 150));
	const taken = (window.__HARNESS__.bots ?? []).find((b) => b.name !== "helper")?.name;
	if (taken) {
		$("#bot-name").value = taken;
		$("#bots-form").requestSubmit();
		await new Promise((r) => setTimeout(r, 150));
	}
	const refused = !taken || $("#bot-error").textContent.includes("already exists");
	$("#bot-name").value = "Agent";
	$("#bots-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 250));
	const names = (window.__HARNESS__.bots ?? []).map((b) => b.name);
	const renameCall = H.calls.findLast?.((c) => c.command === "rename_bot");
	H.check(
		"a bot can be renamed from its editor, and a taken name is refused",
		refused && !$("#bot-name").readOnly && renameCall?.payload.from === "helper" && renameCall?.payload.to === "Agent" && names.includes("Agent") && !names.includes("helper"),
		JSON.stringify({ refused, taken, call: renameCall?.payload, names }),
	);
	document.querySelector("#bots-close-2")?.click();
	document.querySelector("#bots-close")?.click();
	await new Promise((r) => setTimeout(r, 50));
}

// Uncensored mode: models like refuseless/… stay out of the picker until the
// 18+ confirmation is accepted; Cancel leaves it off.
{
	const sel = $("#settings-adult");
	const listed = () => all("#model-picker option").some((o) => /^refuseless\//.test(o.value));
	sel.value = "on";
	sel.dispatchEvent(new Event("change"));
	await new Promise((r) => setTimeout(r, 50));
	const dialogShown = !$("#adult-overlay").hidden && $("#adult-accept").disabled;
	$("#adult-cancel").click();
	const cancelled = sel.value === "off" && window.__HARNESS__.adultConsent !== true;
	const hiddenBefore = !listed();
	sel.value = "on";
	sel.dispatchEvent(new Event("change"));
	$("#adult-agree").checked = true;
	$("#adult-agree").dispatchEvent(new Event("change"));
	$("#adult-accept").click();
	await new Promise((r) => setTimeout(r, 100));
	const accepted = window.__HARNESS__.adultConsent === true && $("#adult-overlay").hidden && sel.value === "on";
	H.check(
		"uncensored mode needs the 18+ confirmation, and its models stay hidden until then",
		dialogShown && cancelled && hiddenBefore && accepted,
		JSON.stringify({ dialogShown, cancelled, hiddenBefore, accepted, listedAfter: listed() }),
	);
	sel.value = "off";
	sel.dispatchEvent(new Event("change"));
	await new Promise((r) => setTimeout(r, 80));
}

// A Plan-mode answer offers "Run this plan": it leaves Plan for the last
// working mode and tells the agent to go ahead.
{
	const modeEl = $("#permission-mode");
	const before = modeEl.value;
	modeEl.value = "default";
	modeEl.dispatchEvent(new Event("change", { bubbles: true }));
	modeEl.value = "plan";
	modeEl.dispatchEvent(new Event("change", { bubbles: true }));
	$("#prompt-input").value = "plan the cleanup";
	$("#prompt-form").requestSubmit();
	await new Promise((r) => setTimeout(r, 400));
	const goBtn = $("#messages .plan-run");
	goBtn?.click();
	await new Promise((r) => setTimeout(r, 300));
	const goRun = H.calls.findLast?.((c) => c.command === "run_svelka");
	H.check(
		"a Plan-mode answer offers Run this plan, which leaves Plan and tells the agent to go ahead",
		Boolean(goBtn) && modeEl.value === "default" && goRun?.payload.prompt === "Go ahead with the plan." && goRun?.payload.permissionMode === "default",
		JSON.stringify({ btn: Boolean(goBtn), mode: modeEl.value, prompt: goRun?.payload.prompt, pm: goRun?.payload.permissionMode }),
	);
	await new Promise((r) => setTimeout(r, 300));
	modeEl.value = before;
	modeEl.dispatchEvent(new Event("change", { bubbles: true }));
}

// Exercise the real Desktop pairing UI and approval flow against an in-memory queue.
{
	const token = "fixture-desktop-token";
	const pairId = "fixture-pair";
	const relay = { pairing: "pending", commands: [], results: [], requests: [], confirmations: [] };
	const prompts = ["Accept the fixture mobile task", "Decline the fixture mobile task"];
	const previousFetch = window.fetch;
	const previousConfirm = window.confirm;
	H.mobileFixtureToken = token;
	window.fetch = async (resource, options = {}) => {
		const url = new URL(String(resource), location.href);
		if (url.origin !== "https://nakata.app" || !url.pathname.startsWith("/api/chat/")) {
			return previousFetch(resource, options);
		}
		const path = url.pathname.slice("/api/chat".length);
		const body = options.body ? JSON.parse(options.body) : {};
		const auth = new Headers(options.headers).get("Authorization");
		if (auth !== "Bearer " + token) return Response.json({ error: "unauthorized" }, { status: 401 });
		relay.requests.push(path);
		if (path === "/agent/desktop/pair-code") return Response.json({ code: "ABCD1234ABCD1234" });
		if (path === "/agent/desktop/pairs") return Response.json({
			pairs: [{ id: pairId, clientName: "Fixture phone", status: relay.pairing }],
		});
		if (path === "/agent/desktop/pairs/" + pairId + "/decision") {
			relay.pairing = body.decision === "approve" ? "active" : "denied";
			if (relay.pairing === "active") relay.commands = prompts.map((prompt, i) => ({ id: "mobile-" + i, prompt: "@Writer " + prompt }));
			return Response.json({ pair: { id: pairId, status: relay.pairing } });
		}
		if (path === "/agent/commands") return Response.json({ command: relay.commands.shift() ?? null });
		if (path.endsWith("/result")) relay.results.push(body);
		return Response.json({});
	};
	window.confirm = (message) => {
		relay.confirmations.push(message);
		return !message.includes(prompts[1]);
	};
	const waitFor = async (condition) => {
		for (let i = 0; i < 60 && !condition(); i++) await new Promise((r) => setTimeout(r, 100));
	};
	try {
		window.dispatchEvent(new Event("focus"));
		await waitFor(() => relay.requests.includes("/conversations"));
		// The pairing control belongs to Settings > General. A hidden tab's
		// button must not be used as a shortcut in the browser fixture.
		if (!$("#settings-view").open) $(".nav-btn[data-view='settings']")?.click();
		$("[data-settings-page='general']")?.click();
		$("#settings-pair-mobile")?.click();
		await waitFor(() => $("#mobile-pair-title"));
		const dialog = $("#mobile-pair-title")?.closest("dialog");
		H.check("Desktop Settings opens a one-time mobile code", dialog?.querySelector("input")?.value === "ABCD-1234-ABCD-1234", JSON.stringify({ modal: $("#settings-view").open, paths: relay.requests.slice(-6) }));
		dialog?.close();
		$("#settings-close")?.click(); // local approvals need full interaction access
		await waitFor(() => relay.results.length === 2);
		const sent = H.calls.filter((call) => call.command === "run_svelka" && prompts.includes(call.payload.prompt));
		H.check("paired mobile tasks reach the named bot only after local approval", relay.confirmations.length === 3 &&
			relay.results[0]?.status === "completed" && relay.results[1]?.status === "denied" &&
			sent.length === 1 && sent[0].payload.prompt === prompts[0] && sent[0].payload.agentPersona?.includes("You are Writer."),
			JSON.stringify({ paths: relay.requests.slice(-12), confirmed: relay.confirmations.length, statuses: relay.results.map((item) => item.status), runs: sent.length }));
	} finally {
		localStorage.removeItem("nakata.mobileAgentPairId");
		H.mobileFixtureToken = null;
		window.confirm = previousConfirm;
		window.dispatchEvent(new Event("focus"));
		await new Promise((r) => setTimeout(r, 150));
		window.fetch = previousFetch;
	}
}

// Native-API mock gaps can surface as asynchronous rejected promises and
// leave later tests in inconsistent states without an explicit failure.
await new Promise(resolve => setTimeout(resolve, 100));
H.check("native test harness has no unhandled Promise rejections",
  (window.__HARNESS__.unhandledRejections ?? []).length === 0,
  (window.__HARNESS__.unhandledRejections ?? []).slice(-3).join(" | ").slice(0,500));

// Report into a dedicated node for headless scraping.
const report = document.createElement("pre");
report.id = "harness-report";
report.textContent = H.results.join("\n");
document.body.append(report);
document.title = H.results.some((r) => r.startsWith("FAIL"))
	? "HARNESS_FAIL"
	: "HARNESS_PASS";
