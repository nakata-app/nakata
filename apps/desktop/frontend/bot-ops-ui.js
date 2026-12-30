// Bots page, "works on its own" half: the approval queue, card status, the
// Activity panel (run now, live run, history, audit detail) and the plan
// editor. Rules live in bot-ops.js; app.js owns the gallery and editor and
// calls in here.

import { approvalBadge, boardRows, botHandoffDraft, CRON_PRESETS, cronProblem, describeCron, fileRows, liveText, nextRun, relativeTime, routinesFromRows, runLine, runStatus } from "./bot-ops.js";

const el = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
};

export function setupBotOps({ invoke, i18n, botAvatar, showPanel, onTakeover }) {
	const $ = (id) => document.getElementById(id);
	const badge = $("m-bots-badge");
	const queue = $("bs-queue");
	const queueList = $("bs-queue-list");
	const schedOff = $("bs-sched-off");
	const runsEl = $("bs-runs");
	const detailEl = $("bs-run-detail");
	const runForm = $("bs-runbar");
	const runInput = $("bs-run-message");
	const stopBtn = $("bs-run-stop");
	const watchBtn = $("bs-screen-watch");
	const screen = $("bs-screen");
	const screenImage = $("bs-screen-image");
	const screenStatus = $("bs-screen-status");
	const routinesEl = $("bot-routines");
	const presetEl = $("bot-routine-preset");
	let overview = new Map();
	let current = null; // bot shown in Activity
	let selected = null; // run id shown in the detail pane
	let liveTimer = null;
	let eventsFrom = 0;
	let eventsOffset = 0;
	let events = [];

	// ---- Approval queue -------------------------------------------------
	async function decide(approval, decision, after) {
		try {
			await invoke("bot_decide", { id: approval.id, decision, note: null });
		} catch (err) {
			window.alert?.(typeof err === "string" ? err : i18n("Could not record the decision"));
		}
		await refreshQueue();
		after?.();
	}

	function approvalRow(a, after) {
		const row = el("div", "bs-approval");
		const head = el("div", "bs-approval-head");
		head.append(el("strong", "", a.bot), el("small", "", relativeTime(a.createdAt)));
		const what = el("code", "bs-approval-what", a.summary);
		const why = el("p", "bs-approval-why", i18n(a.why));
		const actions = el("div", "bs-approval-actions");
		const yes = el("button", "bs-btn bs-primary", i18n("Approve"));
		const no = el("button", "bs-btn", i18n("Deny"));
		yes.type = no.type = "button";
		yes.addEventListener("click", () => decide(a, "approve", after));
		no.addEventListener("click", () => decide(a, "deny", after));
		actions.append(yes, no);
		row.append(head, what, why, actions);
		return row;
	}

	async function refreshQueue() {
		let pending = [];
		try {
			pending = await invoke("bot_approvals", { all: false });
		} catch {
			pending = [];
		}
		const text = approvalBadge(pending.length);
		if (badge) {
			badge.textContent = text;
			badge.hidden = !text;
		}
		if (queueList) {
			queueList.replaceChildren(...pending.map((a) => approvalRow(a)));
			queue.hidden = pending.length === 0;
		}
		return pending;
	}

	// ---- Overview (plan, next run, running) -----------------------------
	async function refreshOverview() {
		try {
			const list = await invoke("bot_overview");
			overview = new Map(list.map((b) => [b.name, b]));
		} catch {
			overview = new Map(); // an older engine without `bot list --json` details
		}
		const scheduled = [...overview.values()].some((b) => b.scheduled);
		if (schedOff) {
			schedOff.hidden = true;
			if (scheduled) {
				try {
					const status = await invoke("bot_scheduler", { action: "status" });
					schedOff.hidden = Boolean(status.loaded);
				} catch {}
			}
		}
		return overview;
	}

	/** Hand-offs between bots, hidden until there is one. */
	async function refreshBoard() {
		const board = $("bs-board");
		const list = $("bs-board-list");
		if (!board || !list) return;
		let messages = [];
		try {
			messages = await invoke("bot_board");
		} catch {
			messages = [];
		}
		const rows = boardRows(messages);
		list.replaceChildren(
			...rows.map((r) => {
				const item = el("li", `bs-board-row kind-${r.kind}`);
				const head = el("div", "bs-board-head");
				head.append(el("strong", "", r.route), el("small", "", [i18n(r.kind), r.status && i18n(r.status), r.when].filter(Boolean).join(" · ")));
				item.append(head, el("p", "", r.text));
				return item;
			}),
		);
		board.hidden = rows.length === 0;
	}

	$("bs-sched-on")?.addEventListener("click", async () => {
		try {
			await invoke("bot_scheduler", { action: "install" });
			schedOff.hidden = true;
		} catch (err) {
			window.alert?.(typeof err === "string" ? err : i18n("Could not turn the scheduler on"));
		}
	});

	/** Status chips and the Activity button on a gallery card. */
	function decorateCard(card, bot) {
		const info = overview.get(bot.name);
		const meta = card.querySelector(".bs-card-meta");
		if (info && meta) {
			if (info.running) meta.prepend(el("span", "bs-chip-live", i18n("running")));
			if (info.pendingApprovals) meta.prepend(el("span", "bs-chip-warn", i18n("{n} waiting", { n: info.pendingApprovals })));
			const next = nextRun(info);
			if (next) meta.append(el("span", "", i18n("next {when}", { when: relativeTime(next) })));
			else if (info.lastRun) meta.append(el("span", "", `${runStatus(info.lastRun).icon} ${relativeTime(info.lastRun.startedAt)}`));
		}
		const top = card.querySelector(".bs-card-top");
		const btn = el("button", "bs-card-edit bs-card-activity");
		btn.type = "button";
		btn.title = i18n("Activity");
		btn.setAttribute("aria-label", i18n("Activity of {name}", { name: bot.name }));
		btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/></svg>';
		btn.addEventListener("click", (event) => {
			event.stopPropagation();
			openActivity(bot);
		});
		top?.lastElementChild?.before(btn);
	}

	// ---- Activity panel --------------------------------------------------
	// Bumped whenever the shown run changes or the panel closes, so a read
	// still in flight cannot repaint (or re-arm polling for) a stale view.
	let generation = 0;
	let screenGeneration = 0;
	let screenTimer = null;
	let stopping = false;

	function closeScreen() {
		screenGeneration++;
		clearTimeout(screenTimer);
		screenTimer = null;
		screen.hidden = true;
		screenImage.hidden = true;
		screenImage.removeAttribute("src");
		watchBtn.textContent = i18n("Watch screen");
		watchBtn.setAttribute("aria-pressed", "false");
	}

	async function captureScreen(mine) {
		try {
			const frame = await invoke("cua_screenshot", { maxEdge: 800 });
			if (mine !== screenGeneration) return;
			if (!frame?.png_base64 || typeof frame.png_base64 !== "string" || frame.png_base64.length > 12_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(frame.png_base64)) {
				throw new Error("SCREEN_CAPTURE_INVALID_FRAME");
			}
			screenImage.src = `data:image/png;base64,${frame.png_base64}`;
			screenImage.hidden = false;
			screenStatus.textContent = i18n("Live · This Mac");
			screenTimer = setTimeout(() => void captureScreen(mine), 1200);
		} catch (error) {
			if (mine !== screenGeneration) return;
			const denied = String(error).includes("SCREEN_RECORDING_DENIED");
			closeScreen();
			screen.hidden = false;
			screenStatus.textContent = i18n(denied
				? "Allow Screen Recording in macOS System Settings, then try again."
				: "Could not capture the Mac screen.");
		}
	}

	// Screen sharing is opt-in and must not keep capturing after the app is
	// backgrounded. Requiring another click on return prevents silent resumption.
	document.addEventListener("visibilitychange", () => {
		if (document.hidden && watchBtn.getAttribute("aria-pressed") === "true") closeScreen();
	});

	watchBtn.addEventListener("click", () => {
		if (watchBtn.getAttribute("aria-pressed") === "true") return closeScreen();
		screen.hidden = false;
		screenStatus.textContent = i18n("Connecting to screen…");
		watchBtn.textContent = i18n("Hide screen");
		watchBtn.setAttribute("aria-pressed", "true");
		void captureScreen(++screenGeneration);
	});

	function stopLive() {
		closeScreen();
		watchBtn.hidden = stopBtn.hidden = true;
		stopping = false;
		generation++;
		if (liveTimer) clearTimeout(liveTimer);
		liveTimer = null;
	}

	async function openActivity(bot) {
		stopLive();
		current = bot;
		selected = null;
		const avatar = $("bs-activity-avatar");
		avatar.replaceChildren(botAvatar(bot, "lg"));
		$("bs-activity-title").textContent = bot.name;
		const info = overview.get(bot.name);
		const plan = (info?.routines ?? bot.routines ?? []).filter((r) => r.enabled !== false);
		$("bs-activity-sub").textContent = plan.length
			? plan.map((r) => (r.cron ? i18n(describeCron(r.cron)) : r.at?.slice(0, 16).replace("T", " "))).join(" · ")
			: i18n("No plan: runs when you start it");
		runInput.value = "";
		showPanel("activity");
		await loadRuns();
	}

	async function loadRuns(selectId) {
		if (!current) return;
		let runs = [];
		try {
			runs = await invoke("bot_runs", { name: current.name, limit: 30 });
		} catch {
			runs = [];
		}
		runsEl.replaceChildren();
		if (!runs.length) {
			runsEl.append(el("p", "bs-hint bs-runs-empty", i18n("No runs yet.")));
			detailEl.replaceChildren();
		}
		for (const run of runs) {
			const line = runLine(run);
			const row = el("button", `bs-run-row tone-${line.status.tone}`);
			row.type = "button";
			row.setAttribute("role", "listitem");
			row.dataset.id = run.id;
			const icon = el("span", "bs-run-icon", line.status.icon);
			icon.title = i18n(line.status.label);
			const body = el("span", "bs-run-body");
			body.append(el("small", "", line.meta), el("span", "", line.outcome || i18n(line.status.label)));
			row.append(icon, body);
			row.addEventListener("click", () => selectRun(run.id));
			runsEl.append(row);
		}
		const target = selectId ?? selected ?? runs[0]?.id;
		if (target) await selectRun(target);
		else stopBtn.hidden = true;
	}

	async function selectRun(id) {
		stopLive();
		if (selected !== id) {
			eventsFrom = 0;
			eventsOffset = 0;
			events = [];
		}
		selected = id;
		for (const row of runsEl.querySelectorAll(".bs-run-row")) row.classList.toggle("on", row.dataset.id === id);
		await paintDetail();
	}

	async function paintDetail() {
		if (!current || !selected) return;
		const mine = generation;
		let detail;
		try {
			detail = await invoke("bot_run_detail", { name: current.name, id: selected, from: eventsFrom, offset: eventsOffset });
		} catch (err) {
			if (mine === generation) detailEl.replaceChildren(el("p", "bs-error", typeof err === "string" ? err : i18n("Could not read the run")));
			return;
		}
		if (mine !== generation) return;
		if (detail.truncated) events = [];
		events = events.concat(detail.events ?? []);
		eventsFrom = detail.next ?? eventsFrom;
		if (typeof detail.offset === "number") eventsOffset = detail.offset;
		const run = detail.record;
		const status = runStatus(run);
		const live = run.status === "running";
		stopBtn.hidden = watchBtn.hidden = !live;
		if (!live) {
			closeScreen();
			stopping = false;
		}
		stopBtn.disabled = stopping;
		stopBtn.textContent = i18n(stopping ? "Stopping bot…" : "Take control");
		const parts = [];
		const head = el("div", `bs-detail-head tone-${status.tone}`);
		head.append(el("span", "bs-run-icon", status.icon), el("strong", "", i18n(status.label)), el("small", "", runLine(run).meta));
		parts.push(head);
		if (run.message) parts.push(el("p", "bs-detail-message", run.message));
		const waiting = (detail.approvals ?? []).filter((a) => a.status === "pending");
		for (const a of waiting) parts.push(approvalRow(a, () => paintDetail()));
		if (run.tools?.length) {
			const list = el("ol", "bs-detail-tools");
			for (const t of run.tools) {
				const item = el("li", t.ok === false ? "bad" : t.ok ? "ok" : "live");
				item.append(el("b", "", t.name), el("code", "", t.summary));
				if (t.error) item.append(el("small", "", t.error));
				list.append(item);
			}
			parts.push(el("h4", "", i18n("Steps")), list);
		}
		const files = fileRows(run);
		if (files.length) {
			const list = el("ul", "bs-detail-files");
			for (const f of files) {
				const item = el("li", f.mode);
				item.append(el("span", "", f.mode === "write" ? i18n("wrote") : i18n("read")), el("code", "", f.path));
				list.append(item);
			}
			parts.push(el("h4", "", i18n("Files")), list);
		}
		const answer = live ? liveText(events) : run.result;
		if (answer) parts.push(el("h4", "", live ? i18n("Writing…") : i18n("Result")), el("div", "bs-detail-answer", answer));
		if (run.error) parts.push(el("p", "bs-detail-error", run.error));
		const decided = (detail.approvals ?? []).filter((a) => a.status !== "pending");
		if (decided.length) {
			const list = el("ul", "bs-detail-files");
			for (const a of decided) {
				const item = el("li", a.status === "approved" ? "write" : "read");
				item.append(el("span", "", i18n(a.status)), el("code", "", a.summary));
				list.append(item);
			}
			parts.push(el("h4", "", i18n("Approvals")), list);
		}
		if (run.usage) parts.push(el("small", "bs-detail-usage", i18n("{in} in · {out} out tokens", { in: run.usage.input, out: run.usage.output })));
		detailEl.replaceChildren(...parts);
		if (live) {
			liveTimer = setTimeout(() => void paintDetail(), waiting.length ? 2500 : 1200);
		} else if (runsEl.querySelector(`.bs-run-row.on .bs-run-icon`)?.textContent === "◌") {
			await loadRuns(selected); // it just finished: refresh the history row
		}
	}

	runForm?.addEventListener("submit", async (event) => {
		event.preventDefault();
		if (!current) return;
		const go = $("bs-run-go");
		go.disabled = true;
		try {
			const { runId } = await invoke("bot_run_start", { name: current.name, message: runInput.value });
			runInput.value = "";
			// The run writes its record within a moment of starting.
			for (let i = 0; i < 20; i++) {
				const runs = await invoke("bot_runs", { name: current.name, limit: 3 }).catch(() => []);
				if (runs.some((r) => r.id === runId)) break;
				await new Promise((resolve) => setTimeout(resolve, 300));
			}
			await loadRuns(runId);
		} catch (err) {
			detailEl.replaceChildren(el("p", "bs-error", typeof err === "string" ? err : i18n("Could not start the run")));
		} finally {
			go.disabled = false;
		}
	});

	stopBtn?.addEventListener("click", async () => {
		if (!current || !selected || stopping) return;
		const mine = generation;
		const bot = current;
		const runId = selected;
		stopping = true;
		stopBtn.disabled = true;
		stopBtn.textContent = i18n("Stopping bot…");
		try {
			await invoke("bot_run_stop", { name: bot.name, id: runId });
			// A TERM signal is only a request: never hand over while the CLI may
			// still be writing. Check the settled process state before opening chat.
			let detail;
			for (let attempt = 0; attempt < 12; attempt++) {
				if (mine !== generation || selected !== runId) return;
				detail = await invoke("bot_run_detail", { name: bot.name, id: runId, from: 0 });
				if (detail?.record?.status !== "running") break;
				await new Promise((resolve) => setTimeout(resolve, 300));
			}
			if (detail?.record?.status === "running" || !detail?.record) {
				throw new Error("The bot has not stopped yet. Check its status before continuing.");
			}
			if (mine !== generation || selected !== runId) return;
			// This only pre-fills the composer. It never silently starts a second run.
			onTakeover?.(bot, botHandoffDraft(bot, detail.record, detail.events), detail.record.cwd);
		} catch (err) {
			if (mine !== generation) return;
			stopping = false;
			stopBtn.disabled = false;
			stopBtn.textContent = i18n("Take control");
			detailEl.prepend(el("p", "bs-error", String(err?.message || err || i18n("Could not stop the run"))));
		}
	});

	// ---- Plan editor ------------------------------------------------------
	function routineRow(r = {}) {
		const row = el("div", "bs-routine");
		const on = el("input");
		on.type = "checkbox";
		on.checked = r.enabled !== false;
		on.title = i18n("On");
		on.className = "r-on";
		const cron = el("input", "r-cron");
		cron.value = r.cron ?? "0 9 * * *";
		cron.spellcheck = false;
		cron.setAttribute("aria-label", i18n("Schedule (cron)"));
		const reads = el("small", "r-reads");
		const paint = () => {
			const problem = cronProblem(cron.value);
			reads.textContent = problem ? i18n(problem) : i18n(describeCron(cron.value));
			row.classList.toggle("invalid", Boolean(problem));
		};
		cron.addEventListener("input", paint);
		const task = el("input", "r-task");
		task.value = r.task ?? "";
		task.placeholder = i18n("What to do each time");
		const catchup = el("select", "r-catchup");
		for (const [value, label] of [["once", "If missed: run once"], ["skip", "If missed: skip"]]) {
			const o = el("option", "", i18n(label));
			o.value = value;
			catchup.append(o);
		}
		catchup.value = r.catchup === "skip" ? "skip" : "once";
		const del = el("button", "r-del", "✕");
		del.type = "button";
		del.setAttribute("aria-label", i18n("Remove routine"));
		del.addEventListener("click", () => row.remove());
		row.dataset.id = r.id ?? "";
		row.append(on, cron, reads, task, catchup, del);
		paint();
		return row;
	}

	if (presetEl) {
		const first = el("option", "", i18n("From a preset…"));
		first.value = "";
		presetEl.append(first);
		for (const p of CRON_PRESETS) {
			const o = el("option", "", i18n(p.label));
			o.value = p.cron;
			presetEl.append(o);
		}
		presetEl.addEventListener("change", () => {
			if (!presetEl.value) return;
			routinesEl.append(routineRow({ cron: presetEl.value }));
			presetEl.value = "";
			routinesEl.lastElementChild?.querySelector(".r-task")?.focus();
		});
	}
	$("bot-routine-add")?.addEventListener("click", () => {
		routinesEl.append(routineRow());
		routinesEl.lastElementChild?.querySelector(".r-task")?.focus();
	});

	/** Load the editor's "on its own" fields for a bot (null: a new bot). */
	function fillWork(bot) {
		const routines = (bot?.routines?.length ? bot.routines : overview.get(bot?.name)?.routines ?? []).filter((r) => r.cron);
		routinesEl.replaceChildren(...routines.map(routineRow));
		$("bot-cwd").value = bot?.cwd ?? "";
		$("bot-talks").value = (bot?.talksTo ?? []).join(", ");
		$("bot-approval-min").value = bot?.approvalTimeoutMin ?? "";
		const work = $("bs-work");
		if (work) work.open = Boolean(routines.length || bot?.cwd || bot?.talksTo?.length);
	}

	/** The fields save_bot takes, plus validated routines (or an error). */
	function collectWork() {
		const rows = [...routinesEl.querySelectorAll(".bs-routine")].map((row) => ({
			id: row.dataset.id,
			enabled: row.querySelector(".r-on").checked,
			cron: row.querySelector(".r-cron").value,
			task: row.querySelector(".r-task").value,
			catchup: row.querySelector(".r-catchup").value,
		}));
		const plan = routinesFromRows(rows);
		const minutes = Number($("bot-approval-min").value);
		return {
			fields: {
				cwd: $("bot-cwd").value.trim() || null,
				talksTo: $("bot-talks").value.split(",").map((t) => t.trim()).filter(Boolean),
				approvalTimeoutMin: Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : null,
			},
			...plan,
		};
	}

	/** Save the plan only when it changed (the CLI also turns the scheduler on). */
	async function savePlan(name, routines, previous = []) {
		const same = JSON.stringify(routines) === JSON.stringify(previous.filter((r) => r.cron).map((r) => ({ id: r.id, cron: r.cron, task: r.task, catchup: r.catchup === "skip" ? "skip" : "once", enabled: r.enabled !== false })));
		if (same) return;
		await invoke("bot_plan_save", { name, routines });
	}

	// The badge keeps counting while the page is closed (cheap file read).
	void refreshQueue();
	setInterval(() => void refreshQueue(), 15_000);

	return { refreshQueue, refreshOverview, refreshBoard, decorateCard, openActivity, stopLive, fillWork, collectWork, savePlan };
}
