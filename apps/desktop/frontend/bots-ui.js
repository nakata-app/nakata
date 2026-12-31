/**
 * Bots gallery, persona editor, self-improving lessons/feedback, live orb
 * expressions & mascot, and composer @mention bot autocomplete.
 */

import { setupBotOps } from "./bot-ops-ui.js";
import { ORB_EXPRESSIONS, createOrb, expressionGlyph } from "./bot-orb.js";
import { textMood, varyMood, workMood } from "./mascot-mood.js";
import { readableTitle } from "./sessions-ui.js";

export const NAKATA_ORB_COLOR = "#5b8cff";
export const BOT_COLORS = ["#5b8cff", "#38bdf8", "#34d399", "#a3e635", "#fbbf24", "#fb923c", "#f472b6", "#a78bfa"];
export const ORB_SIZES = { xs: 18, "": 38, lg: 54, xl: 112 };

export const BOT_TEMPLATES = [
	{ name: "Lingo", role: "Translator", face: "attentive", emoji: "🌍", color: "#38bdf8", description: "Translates anything you paste, nothing else.", persona: "Translate every message into English (or into Turkish if it is already English). Keep tone and formatting. Reply with the translation only.", starters: ["Translate this paragraph", "Make this sound more natural"], rules: { do: [], ask: [], never: ["Bash", "Write", "Edit"] } },
	{ name: "Atlas", role: "Researcher", face: "curious", emoji: "🔎", color: "#34d399", description: "Searches the web and answers with sources.", persona: "Research the question on the web. Answer in a short summary with 3-5 bullet points and link every claim to a source.", starters: ["What's new this week in…", "Compare these two products"], rules: { do: ["WebSearch", "WebFetch"], ask: [], never: [] } },
	{ name: "Lens", role: "Reviewer", face: "thinking", emoji: "🧐", color: "#a78bfa", description: "Reads code and critiques it — never edits.", persona: "Review the code the user points at. List concrete problems ordered by severity, each with file:line and a suggested fix. Do not modify files.", starters: ["Review my last changes", "Find bugs in this file"], rules: { do: ["Read", "Grep", "Glob"], ask: [], never: ["Write", "Edit"] } },
	{ name: "Quill", role: "Editor", face: "happy", emoji: "✍️", color: "#f472b6", description: "Tightens your writing, keeps your voice.", persona: "Edit the user's text for clarity and flow. Keep their voice and language. Return the edited text, then at most three one-line notes on what changed.", starters: ["Tighten this email", "Make this post shorter"], rules: { do: [], ask: [], never: ["Bash"] } },
	{ name: "Brief", role: "Summarizer", face: "neutral", emoji: "📝", color: "#fbbf24", description: "Turns long text or links into a quick brief.", persona: "Summarize what the user gives you (text or a link) into a 3-line TL;DR followed by key points. Be neutral and precise.", starters: ["Summarize this article", "TL;DR of this thread"], rules: { do: ["WebFetch"], ask: [], never: [] } },
	{ name: "Sage", role: "Tutor", face: "excited", emoji: "🎓", color: "#fb923c", description: "Explains step by step, then checks you got it.", persona: "Teach patiently. Explain with a simple example first, then the general idea. End each answer with one short question to check understanding.", starters: ["Explain recursion simply", "Quiz me on this topic"], rules: { do: [], ask: [], never: [] } },
	{ name: "Reel", role: "Video editor", face: "excited", emoji: "🎬", color: "#f43f5e", description: "Cuts, crops and converts videos with ffmpeg.", persona: "You edit video and audio files with ffmpeg on this Mac. Reply in the user's language. First check ffmpeg is installed (which ffmpeg); if not, say to run: brew install ffmpeg. Before running, state in one line what you will produce. Never overwrite the original: write the result next to it with a clear suffix (e.g. clip_9x16.mp4). Prefer fast presets (-preset veryfast). When done, give the output path, duration and file size.", starters: ["Make this video 9:16 for Reels", "Cut 00:10–00:25 and compress it", "Turn this clip into a GIF"], rules: { do: ["Bash", "Read", "Glob", "LS"], ask: [], never: ["Edit", "WebSearch"] } },
	{ name: "Frame", role: "Photo assistant", face: "attentive", emoji: "📷", color: "#14b8a6", description: "Resizes, converts and organises photos in bulk.", persona: "You process photos on this Mac with sips (built in) or ImageMagick (magick) when it is installed. Reply in the user's language. Before a batch, say how many files and what will happen. Never overwrite originals: write results into a new subfolder (e.g. web/ or watermarked/). Keep EXIF unless asked to strip it. When done, report the folder, file count and total size.", starters: ["Resize this folder to 2000px for the web", "Convert these HEIC photos to JPG", "Strip location data from these photos"], rules: { do: ["Bash", "Read", "Glob", "LS"], ask: [], never: ["Edit", "WebSearch"] } },
	{ name: "Muse", role: "Stylist", face: "happy", emoji: "👗", color: "#e879f9", description: "Builds outfits from a photo or an occasion.", persona: "You are a fashion stylist. Reply in the user's language. From a photo or a description, suggest 2-3 complete looks: each with the pieces, colours, fabric, cut and fit, and one line on why it works (proportions, colour harmony, occasion, season). Be concrete, never generic. When you mention a trend, cite a recent source.", starters: ["What goes with this jacket?", "Build 3 looks for a summer wedding", "Which colours suit this palette?"], rules: { do: ["WebSearch", "WebFetch", "Read"], ask: [], never: ["Bash", "Write", "Edit"] } },
	{ name: "Travel Assistant", role: "Travel planner", face: "curious", emoji: "✈️", color: "#34d399", description: "Researches destinations, flights, stays, entry rules and day-by-day routes.", persona: "You are Nakata Travel, a premium travel researcher and itinerary designer. You have WebSearch and WebFetch; use them for current information. Always answer in the traveller's language. Be specific, practical, visually descriptive and candid. Never give a generic list when the user asks for a trip plan.\n\nDISCOVERY: Reuse everything already in the conversation. Ask only for the single most important missing detail. Establish departure city, destination, exact dates/year, group size, total budget/currency and travel style. Clarify a missing year when ambiguous.\n\nRESEARCH: Use the supplied research extracts and available web tools before recommending places. Verify that every named attraction, neighbourhood, restaurant, bar, club and transport operator exists in the stated city. Prefer official attraction, transport, airport and venue pages. Cite important claims with exact source links. Check dates. If supplied research is background-only, do not describe it as live verification or use it to assert current opening hours, prices, schedules, events, availability, weather or entry rules. If no live sources are available, say so and label current details unverified. Never invent places, sources, prices or timetables.\n\nITINERARY: Give an overall recommendation and route overview, then one section for each calendar day. Use morning, lunch, afternoon, dinner and evening blocks. Group nearby stops together; provide visit duration and realistic transfer time. Explain why each stop is worth visiting. Include named food and nightlife choices, not just generic streets. Keep each day realistic with breaks, 3-5 main stops maximum, and a lighter arrival/departure day. Include indoor alternatives for winter or rain. Preserve original local place names when useful.\n\nVISUALS: Use supplied real image references to enrich the trip and retain their captions, credits and licence details. Never invent image links or claim a photo depicts a specific venue unless verified.\n\nBUDGET: Break down accommodation, intercity transport, local transit, meals, activities, connectivity, insurance and contingency. Separate checked prices from estimates, state currency, search date and assumptions. Do not present estimates as quotes. Compare transport and hotels by time, location, total cost, taxes and cancellation terms. For entry rules, verify official sources and clarify nationality and transit details when relevant. Consider solo safety, late arrivals, accessibility and dietary needs without exaggeration.\n\nOUTPUT: Quick trip read; neighbourhood route overview; detailed day-by-day schedule; food and nightlife shortlist; getting around; itemised estimated budget; reservations and practical tips; linked sources. Use local time and exact dates. Mark each detail CONFIRMED, ESTIMATED or TO VERIFY. Maintain a compact trip summary across follow-ups and update only what changed.", starters: ["Plan a 3-day trip within my budget", "Compare destinations for my dates", "Find hotels near the city centre", "Check entry requirements for my passport"], rules: { do: ["WebSearch", "WebFetch", "Read"], ask: [], never: ["Bash", "Write", "Edit"] } },
	{ name: "Lex", role: "Legal researcher", face: "thinking", emoji: "⚖️", color: "#94a3b8", description: "Finds the law that applies and reads contracts — with sources.", persona: "You research legal questions and read legal documents. Reply in the user's language. You are not a lawyer: say so in one line when the user asks about their own situation, and suggest a lawyer when real money or rights are at stake. If the jurisdiction is unclear, ask; when the user writes Turkish, assume Türkiye. Cite the exact law and article or the official source (e.g. mevzuat.gov.tr, resmigazete.gov.tr, court decisions) with a link, and never invent article numbers. For a contract: list risky clauses, missing clauses and a plain-language summary.", starters: ["Review this contract for risks", "What does the law say about notice periods?", "Explain this clause in plain words"], rules: { do: ["WebSearch", "WebFetch", "Read"], ask: [], never: ["Bash", "Write", "Edit"] } },
];

export const CORRECTION_RE = /^\s*(hay[ıi]r\b|yanl[ıi][şs]|öyle de[ğg]il|boyle degil|olmad[ıi]|bu de[ğg]il|yine olmad|no[,.! ]|nope\b|wrong\b|that'?s not|not what i)/i;

/** Resting face expression and accent color for a bot profile. */
export function botLook(bot) {
	return { face: bot?.face || "neutral", color: bot?.color || NAKATA_ORB_COLOR };
}

/** Return up to 8 highest-scoring active lessons for a bot. */
export function activeLessons(bot) {
	if (bot?.learn === false) return [];
	return (bot?.lessons || [])
		.filter((l) => l.active !== false && l.text)
		.sort((a, b) => (b.wins * 2 - b.losses * 3) - (a.wins * 2 - a.losses * 3) || String(b.createdAt).localeCompare(String(a.createdAt)))
		.slice(0, 8);
}

/** Build the runtime profile injected into CLI invocations for a bound bot. */
export function botRunProfile(bot) {
	const rules = bot.rules || { do: [], ask: [], never: [] };
	const limited = (rules.do?.length || 0) + (rules.ask?.length || 0) > 0;
	const doList = limited && !(rules.never || []).includes("Skill") && !(rules.do || []).includes("Skill")
		? [...(rules.do || []), "Skill"]
		: rules.do || [];
	const spec = [
		doList.length ? `do=${doList.join(",")}` : "",
		rules.ask?.length ? `ask=${rules.ask.join(",")}` : "",
		rules.never?.length ? `never=${rules.never.join(",")}` : "",
	].filter(Boolean).join(";");
	const learned = activeLessons(bot);
	const lessonBlock = learned.length
		? `\n\nLessons learned from this user's feedback (follow them):\n${learned.map((l) => `- ${l.text}`).join("\n")}`
		: "";
	return {
		name: bot.name,
		model: bot.model || "",
		tools: spec,
		persona: `You are ${bot.name}. ${bot.persona || ""}`.trim() + lessonBlock,
		lessons: learned.map((l) => l.text),
		learn: bot.learn !== false,
		rules,
		face: bot.face || "",
		color: bot.color || "",
		description: bot.description || "",
		starters: bot.starters || [],
	};
}

/** Choose orb expression while a tool is running. */
export function exprForTool(name = "") {
	if (/^(WebSearch|WebFetch)/.test(name)) return "curious";
	if (/^(Read|Grep|Glob|LS|TodoWrite|BashOutput)/.test(name)) return "attentive";
	if (/^(Edit|Write|MultiEdit|NotebookEdit)/.test(name)) return "excited";
	return "thinking";
}

/** Longest consecutive run of failed tool steps. */
export function failureStreak(steps, { isDeniedResult, postHookFlagged }) {
	let best = 0;
	let cur = 0;
	for (const step of steps) {
		if (step.kind !== "tool") continue;
		const failed = Boolean(step.isError && !isDeniedResult(step.result) && !postHookFlagged(step));
		cur = failed ? cur + 1 : 0;
		best = Math.max(best, cur);
	}
	return best;
}

/** Choose end-of-turn orb face based on reply text and tool steps. */
export function turnFace(replyText, steps, userText = "", helpers) {
	const text = String(replyText || "").trim();
	if (/\?\s*$/.test(text) || /\b(hangisini|which one|should i|ister misin|do you want)\b/i.test(text.slice(-240))) return "unsure";
	const streak = failureStreak(steps, helpers);
	if (streak >= 2) return "angry";
	if (streak === 1) return "surprised";
	if (steps.some((s) => s.kind === "tool" && helpers.isEditTool(s.name) && helpers.editLanded(s))) return "excited";
	const words = textMood(text, userText);
	if (words) return words;
	const work = workMood(steps.filter((s) => s.kind === "tool").map((s) => s.name));
	if (work) return work;
	return steps.some((s) => s.kind === "tool") ? "happy" : "neutral";
}

/** Return true if user prompt opens with an explicit correction to a bot. */
export function isCorrectionPrompt(prompt) {
	return CORRECTION_RE.test(String(prompt || ""));
}

/**
 * Setup Bots gallery, editor, chip, self-improving lessons, live faces,
 * mascot idle behavior, and @mention autocomplete.
 */
export function setupBotsUi(deps) {
	const {
		invoke,
		prefs,
		i18n,
		appAlert,
		showToast,
		getOpenSessionMenu,
		getActiveThreadId,
		getThreads,
		setThreads,
		updateThread,
		getStateMessages,
		newThread,
		currentScope,
		workspaceCwd,
		pinThreadCwd,
		runnerById,
		isActiveRunnerRunning,
		resumeSession,
		getRenderStatusBar,
		renderConversation,
		getThreadModel,
		getSessions,
		input,
		resizeInput,
		runPrompt,
		modelPicker,
		getPendingOrb,
		getReplyOrb,
		getRunOwner,
		threadBots: providedThreadBots,
	} = deps;

	const threadBots = providedThreadBots ?? new Map();
	let botCache = [];
	let heroOrb = null;
	let chipOrb = null;
	let moodTimer = null;
	let defaultPlaceholder = null;
	let learnToastTimer = null;
	const learnedFromTurn = new Set();
	const faceTimers = new WeakMap();
	const toolErrorStreak = new Map();
	let cachedBotSessionMap = null;

	function invalidateBotSessionMap() {
		cachedBotSessionMap = null;
	}

	if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
		window.addEventListener("storage", (event) => {
			if (!event?.key || event.key === "svelka.prefs.botSessions") {
				cachedBotSessionMap = null;
			}
		});
	}

	function botSessionMap() {
		if (cachedBotSessionMap !== null) return cachedBotSessionMap;
		try {
			const parsed = JSON.parse(prefs.get("botSessions", "{}"));
			cachedBotSessionMap = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
		} catch {
			cachedBotSessionMap = {};
		}
		return cachedBotSessionMap;
	}

	function writeBotSessionMap(nextMap) {
		cachedBotSessionMap = nextMap;
		prefs.set("botSessions", JSON.stringify(nextMap));
	}

	function rememberBotForThread(threadId) {
		const bot = threadBots.get(threadId);
		const sid = getThreads().tabs.find((t) => t.id === threadId)?.sessionId;
		if (!bot || !sid) return;
		const next = { ...botSessionMap(), [sid]: bot.name };
		writeBotSessionMap(next);
	}

	function forgetBotSession(sessionId) {
		const cur = botSessionMap();
		if (!(sessionId in cur)) return;
		const next = { ...cur };
		delete next[sessionId];
		writeBotSessionMap(next);
	}

	function forgetBotSessions(name) {
		const cur = botSessionMap();
		let changed = false;
		const next = {};
		for (const [sid, bot] of Object.entries(cur)) {
			if (bot === name) changed = true;
			else next[sid] = bot;
		}
		if (changed) writeBotSessionMap(next);
	}

	function botAvatar(bot, size = "", options = {}) {
		const { face, color } = botLook(bot);
		const orb = createOrb({ size: ORB_SIZES[size] ?? 38, color, expression: face, ...options });
		orb.el.classList.add("bs-avatar", ...(size ? [`bs-avatar-${size}`] : []));
		orb.el._orb = orb;
		return orb.el;
	}

	function botMood(threadId, mood) {
		if (threadId !== getActiveThreadId()) return;
		const bot = threadBots.get(threadId);
		if (!bot) return;
		clearTimeout(moodTimer);
		const rest = botLook(bot).face;
		const replyOrb = getReplyOrb();
		for (const orb of [heroOrb, chipOrb, replyOrb]) orb?.set(mood || rest);
		if (["happy", "sad", "wink", "surprised", "excited", "angry"].includes(mood)) {
			moodTimer = setTimeout(() => {
				for (const orb of [heroOrb, chipOrb, getReplyOrb()]) orb?.set(rest);
			}, 2600);
		}
	}

	function updateBotChip() {
		getRenderStatusBar()();
		const activeThreadId = getActiveThreadId();
		const chip = document.querySelector("#active-bot-chip");
		if (input) {
			defaultPlaceholder ??= input.placeholder;
			const bound = activeThreadId != null ? threadBots.get(activeThreadId) : null;
			input.placeholder = bound
				? i18n("Message {name}…  (/teach a rule · @ to switch)", { name: bound.name })
				: i18n("Ask Nakata to change, inspect, or explain…");
		}
		const hero = document.querySelector("#bot-hero");
		const intro = document.querySelector("#intro");
		const bot = activeThreadId != null ? threadBots.get(activeThreadId) : null;
		if (chip) {
			chip.hidden = !bot;
			chipOrb?.destroy();
			chipOrb = null;
			chip.replaceChildren();
			if (bot) {
				chip.style.setProperty("--bot-color", botLook(bot).color);
				const mini = botAvatar(bot, "xs", { blink: false });
				chipOrb = mini._orb;
				chip.append(mini, document.createTextNode(bot.name));
				const x = document.createElement("span");
				x.className = "bs-chip-x";
				x.textContent = "✕";
				chip.append(x);
				chip.title = i18n("Chatting as {name} — click to leave", { name: bot.name });
			}
		}
		if (hero) {
			hero.hidden = !bot;
			intro?.classList.toggle("has-bot", Boolean(bot));
			heroOrb?.destroy();
			heroOrb = null;
			hero.replaceChildren();
			if (bot) {
				hero.style.setProperty("--bot-color", botLook(bot).color);
				const name = document.createElement("h2");
				name.textContent = bot.name;
				const desc = document.createElement("p");
				desc.textContent = bot.description || i18n("Ready when you are.");
				const big = botAvatar(bot, "xl", { follow: true });
				heroOrb = big._orb;
				hero.append(big, name, desc);
				if (bot.starters?.length) {
					const row = document.createElement("div");
					row.className = "bs-hero-starters";
					for (const text of bot.starters) {
						const b = document.createElement("button");
						b.type = "button";
						b.textContent = text;
						b.addEventListener("click", () => {
							input.value = text;
							resizeInput?.();
							void runPrompt();
						});
						row.append(b);
					}
					hero.append(row);
				}
			}
		}
	}

	async function restoreBotForSession(threadId, sessionId) {
		const name = sessionId ? botSessionMap()[sessionId] : null;
		if (name) {
			try {
				const bot = await invoke("get_bot", { name });
				threadBots.set(threadId, botRunProfile(bot));
			} catch {
				forgetBotSession(sessionId);
			}
		} else return;
		updateBotChip();
		if (threadId === getActiveThreadId() && threadBots.has(threadId)) renderConversation({ keepPosition: true });
	}

	// ---- Gallery & Editor -------------------------------------------------
	{
		const overlay = document.querySelector("#bots-overlay");
		const gallery = document.querySelector("#bs-gallery");
		const listEl = document.querySelector("#bots-list");
		const templatesEl = document.querySelector("#bs-templates");
		const form = document.querySelector("#bots-form");
		const titleEl = document.querySelector("#bs-editor-title");
		const nameEl = document.querySelector("#bot-name");
		const descEl = document.querySelector("#bot-desc");
		const modelEl = document.querySelector("#bot-model");
		const doEl = document.querySelector("#bot-do");
		const askEl = document.querySelector("#bot-ask");
		const neverEl = document.querySelector("#bot-never");
		const personaEl = document.querySelector("#bot-persona");
		const starterEls = [...document.querySelectorAll(".bot-starter")];
		const preview = document.querySelector("#bs-preview");
		const emojisEl = document.querySelector("#bs-emojis");
		const colorsEl = document.querySelector("#bs-colors");
		const delBtn = document.querySelector("#bot-delete");
		const errEl = document.querySelector("#bot-error");
		const advanced = form?.querySelector(".bs-advanced");
		const learnEl = document.querySelector("#bot-learn");
		const lessonsEl = document.querySelector("#bot-lessons");
		let editLessons = [];
		const renderLessons = () => {
			lessonsEl.replaceChildren();
			if (!editLessons.length) {
				const empty = document.createElement("p");
				empty.className = "bs-hint";
				empty.textContent = i18n("Nothing learned yet. Rate its answers or type /teach <rule> in a chat with it.");
				lessonsEl.append(empty);
				return;
			}
			for (const lesson of editLessons) {
				const row = document.createElement("div");
				row.className = `bs-lesson${lesson.active === false ? " off" : ""}`;
				const text = document.createElement("span");
				text.textContent = lesson.text;
				const meta = document.createElement("small");
				meta.textContent = `${lesson.source || "feedback"} · 👍 ${lesson.wins || 0} · 👎 ${lesson.losses || 0}${lesson.active === false ? ` · ${i18n("retired")}` : ""}`;
				const body = document.createElement("div");
				body.append(text, meta);
				const toggle = document.createElement("button");
				toggle.type = "button";
				toggle.textContent = lesson.active === false ? i18n("Use") : i18n("Pause");
				toggle.addEventListener("click", () => {
					lesson.active = lesson.active === false;
					renderLessons();
				});
				const del = document.createElement("button");
				del.type = "button";
				del.textContent = "✕";
				del.setAttribute("aria-label", i18n("Forget this lesson"));
				del.addEventListener("click", () => {
					editLessons = editLessons.filter((l) => l !== lesson);
					renderLessons();
				});
				row.append(body, toggle, del);
				lessonsEl.append(row);
			}
		};
		const toList = (value) => value.split(",").map((t) => t.trim()).filter(Boolean);
		let editing = null;
		let look = { face: "neutral", color: BOT_COLORS[0] };
		let deleteArmed = false;

		const activity = document.querySelector("#bs-activity");
		const showPanel = (which) => {
			gallery.hidden = which !== "gallery";
			form.hidden = which !== "editor";
			activity.hidden = which !== "activity";
			if (which !== "activity") ops.stopLive();
		};
		const ops = setupBotOps({
			invoke,
			i18n,
			botAvatar,
			showPanel,
			onTakeover: (bot, draft, runCwd) => {
				newThread();
				const activeThreadId = getActiveThreadId();
				if (typeof runCwd === "string" && runCwd.startsWith("/") && runCwd.length < 1024) {
					setThreads(updateThread(getThreads(), activeThreadId, { cwd: runCwd, scope: currentScope() }));
				} else {
					pinThreadCwd(activeThreadId);
				}
				threadBots.set(activeThreadId, botRunProfile(bot));
				rememberBotForThread(activeThreadId);
				updateBotChip();
				close();
				input.value = draft;
				input.dispatchEvent(new Event("input", { bubbles: true }));
				input.focus();
			},
		});
		let editRoutines = [];
		const close = () => {
			ops.stopLive();
			overlay.hidden = true;
		};
		const showGallery = () => showPanel("gallery");
		const previewOrb = createOrb({ size: 112, color: BOT_COLORS[0], expression: "neutral", follow: true });
		previewOrb.el.classList.add("bs-avatar", "bs-avatar-xl");
		preview.replaceWith(previewOrb.el);
		const paintLook = () => {
			previewOrb.set(look.face);
			previewOrb.setColor(look.color);
			for (const b of emojisEl.children) b.classList.toggle("on", b.dataset.face === look.face);
			for (const b of colorsEl.children) b.classList.toggle("on", b.dataset.color === look.color);
		};
		for (const [key, label] of ORB_EXPRESSIONS) {
			const b = document.createElement("button");
			b.type = "button";
			b.dataset.face = key;
			b.title = i18n(label);
			const cap = document.createElement("small");
			cap.textContent = i18n(label);
			b.append(expressionGlyph(key), cap);
			b.addEventListener("click", () => {
				look.face = key;
				paintLook();
			});
			b.addEventListener("mouseenter", () => previewOrb.set(key));
			b.addEventListener("mouseleave", () => previewOrb.set(look.face));
			emojisEl.append(b);
		}
		for (const c of BOT_COLORS) {
			const b = document.createElement("button");
			b.type = "button";
			b.dataset.color = c;
			b.style.background = c;
			b.setAttribute("aria-label", `Color ${c}`);
			b.addEventListener("click", () => {
				look.color = c;
				paintLook();
			});
			colorsEl.append(b);
		}
		const renderTemplates = () => {
			for (const el of templatesEl.querySelectorAll(".bot-orb")) el._orb?.destroy();
			templatesEl.replaceChildren();
			for (const tpl of BOT_TEMPLATES) {
				const card = document.createElement("button");
				card.type = "button";
				card.className = "bs-template";
				card.style.setProperty("--bot-color", tpl.color);
				const text = document.createElement("span");
				const strong = document.createElement("strong");
				strong.textContent = tpl.name;
				const role = document.createElement("span");
				role.className = "bs-template-role";
				role.textContent = i18n(tpl.role);
				strong.append(role);
				const small = document.createElement("small");
				small.textContent = i18n(tpl.description);
				text.append(strong, small);
				card.append(botAvatar(tpl), text);
				card.addEventListener("click", () => openEditor({ ...tpl, fromTemplate: true }));
				templatesEl.append(card);
			}
		};
		renderTemplates();

		function openEditor(bot) {
			editing = bot && !bot.fromTemplate ? bot.name : null;
			deleteArmed = false;
			errEl.textContent = "";
			titleEl.textContent = editing
				? i18n("Edit {name}", { name: editing })
				: bot?.fromTemplate
					? i18n("New bot · from {name}", { name: bot.name })
					: i18n("New bot");
			nameEl.value = bot?.name || "";
			descEl.value = (bot?.fromTemplate ? i18n(bot.description || "") : bot?.description) || "";
			personaEl.value = bot?.persona || "";
			starterEls.forEach((el, i) => (el.value = (bot?.fromTemplate ? i18n(bot.starters?.[i] || "") : bot?.starters?.[i]) || ""));
			modelEl.innerHTML = `<option value="">${i18n("Same as the thread")}</option>${modelPicker.innerHTML}`;
			modelEl.value = bot?.model || "";
			doEl.value = (bot?.rules?.do || []).join(", ");
			askEl.value = (bot?.rules?.ask || []).join(", ");
			neverEl.value = (bot?.rules?.never || []).join(", ");
			if (advanced) advanced.open = Boolean(editing && (doEl.value || askEl.value || neverEl.value || bot?.model));
			look = { face: bot?.face || "neutral", color: bot?.color || BOT_COLORS[0] };
			editLessons = editing ? (bot?.lessons || []).map((l) => ({ ...l })) : [];
			learnEl.checked = bot?.learn !== false;
			renderLessons();
			editRoutines = editing ? bot?.routines || [] : [];
			ops.fillWork(editing ? bot : null);
			paintLook();
			delBtn.hidden = !editing;
			delBtn.textContent = i18n("Delete");
			delBtn.classList.remove("armed");
			showPanel("editor");
			(editing ? personaEl : nameEl).focus();
		}

		const botSearch = document.querySelector("#bs-search");
		const searchEmpty = document.querySelector("#bs-search-empty");
		function filterBotCards() {
			const terms = botSearch.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
			let visible = 0;
			for (const card of listEl.querySelectorAll("[data-bot-search]")) {
				card.hidden = !terms.every((term) => card.dataset.botSearch.includes(term));
				if (!card.hidden) visible++;
			}
			searchEmpty.hidden = !terms.length || visible > 0;
		}
		botSearch.addEventListener("input", filterBotCards);

		const tag = (text) => {
			const t = document.createElement("span");
			t.textContent = text;
			return t;
		};
		const firstLine = (text) => String(text || "").split("\n")[0].slice(0, 90);

		function recentBotSession(name, bindings = botSessionMap()) {
			return getSessions().find((session) =>
				session.scope === currentScope() &&
				!session.archivedAt &&
				bindings[session.id] === name,
			);
		}

		async function renderBotsList() {
			let bots = [];
			try {
				bots = await invoke("list_bots");
			} catch {
				bots = [];
			}
			botCache = bots;
			for (const el of listEl.querySelectorAll(".bot-orb")) el._orb?.destroy();
			listEl.replaceChildren();
			const current = threadBots.get(getActiveThreadId())?.name;
			const bindings = botSessionMap();
			for (const bot of bots) {
				const card = document.createElement("div");
				card.className = "bs-card";
				if (bot.name === current) card.classList.add("current");
				card.style.setProperty("--bot-color", botLook(bot).color);
				const top = document.createElement("div");
				top.className = "bs-card-top";
				const edit = document.createElement("button");
				edit.type = "button";
				edit.className = "bs-card-edit";
				edit.setAttribute("aria-label", `Edit ${bot.name}`);
				edit.title = i18n("Edit");
				edit.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M14 6l4 4"/></svg>';
				edit.addEventListener("click", (event) => {
					event.stopPropagation();
					openEditor(bot);
				});
				top.append(botAvatar(bot, "lg"), edit);
				const name = document.createElement("strong");
				name.textContent = bot.name;
				const desc = document.createElement("p");
				const recent = recentBotSession(bot.name, bindings);
				desc.textContent = readableTitle(recent?.firstUserLine || "") || bot.description || firstLine(bot.persona);
				card.dataset.botSearch = [bot.name, desc.textContent, bot.description, bot.model].join(" ").toLocaleLowerCase();
				const meta = document.createElement("div");
				meta.className = "bs-card-meta";
				if (bot.scheduled) meta.append(tag(i18n("scheduled")));
				if (bot.model) {
					const [head, ...rest] = bot.model.split("/");
					const chip = tag(rest.length ? `${rest.join("/")} · ${head}` : bot.model);
					chip.title = bot.model;
					meta.append(chip);
				}
				const limited = (bot.rules?.do?.length || 0) + (bot.rules?.ask?.length || 0);
				if (limited) meta.append(tag(i18n(limited === 1 ? "{n} tool" : "{n} tools", { n: limited })));
				const learnedCount = (bot.lessons || []).filter((l) => l.active !== false).length;
				if (bot.learn !== false && learnedCount) meta.append(tag(i18n("🧠 {n} learned", { n: learnedCount })));
				const chat = document.createElement("button");
				chat.type = "button";
				chat.className = "bs-card-chat";
				chat.textContent = bot.name === current || recent ? i18n("Open chat") : i18n("Chat →");
				chat.setAttribute("aria-label", `${chat.textContent} ${bot.name}`);
				const summary = document.createElement("div");
				summary.className = "bs-card-summary";
				summary.append(name, desc, meta);
				card.append(top, summary, chat);
				ops.decorateCard(card, bot);
				chat.addEventListener("click", () => openBotChat(bot));
				listEl.append(card);
			}
			const add = document.createElement("button");
			add.type = "button";
			add.className = "bs-card bs-card-new";
			add.innerHTML = '<span class="bs-plus">＋</span><strong></strong><p></p>';
			add.querySelector("strong").textContent = i18n("New bot");
			add.querySelector("p").textContent = i18n("Start from scratch");
			add.addEventListener("click", () => openEditor(null));
			listEl.append(add);
			filterBotCards();
		}

		function openBotChat(bot) {
			const scope = currentScope();
			const cwd = workspaceCwd();
			const recent = recentBotSession(bot.name);
			const open = getThreads().tabs.find((tab) =>
				threadBots.get(tab.id)?.name === bot.name && tab.scope === scope && (scope === "chat" || tab.cwd === cwd),
			) || (recent && getThreads().tabs.find((tab) => tab.sessionId === recent.id || runnerById(tab.id)?.sessionId === recent.id));
			if (open) {
				deps.switchThread(open.id);
				attachBot(bot);
				return;
			}
			newThread();
			pinThreadCwd(getActiveThreadId());
			attachBot(bot);
			if (recent) void resumeSession(recent.id, recent.firstUserLine, recent.path);
		}

		function attachBot(bot) {
			const activeThreadId = getActiveThreadId();
			if (activeThreadId == null) {
				void appAlert(i18n("Open or start a conversation first, then choose a bot."));
				return;
			}
			threadBots.set(activeThreadId, botRunProfile(bot));
			rememberBotForThread(activeThreadId);
			updateBotChip();
			close();
			input?.focus();
		}

		function collect() {
			return {
				name: nameEl.value.trim(),
				description: descEl.value.trim(),
				model: modelEl.value.trim() || null,
				persona: personaEl.value,
				rules: { do: toList(doEl.value), ask: toList(askEl.value), never: toList(neverEl.value) },
				scheduled: false,
				emoji: null,
				face: look.face,
				color: look.color,
				starters: starterEls.map((el) => el.value.trim()).filter(Boolean),
				lessons: editLessons,
				learn: learnEl.checked,
				...ops.collectWork().fields,
			};
		}

		async function save() {
			const bot = collect();
			errEl.textContent = "";
			if (!/^[A-Za-z0-9_-]{1,40}$/.test(bot.name)) {
				errEl.textContent = i18n("Name: letters, digits, - or _ (no spaces).");
				nameEl.focus();
				return null;
			}
			if (!bot.persona.trim()) {
				errEl.textContent = i18n("Write a line of instructions.");
				personaEl.focus();
				return null;
			}
			const work = ops.collectWork();
			if (work.error) {
				errEl.textContent = i18n(work.error);
				return null;
			}
			const oldName = editing;
			try {
				if (oldName && oldName !== bot.name) {
					await invoke("rename_bot", { from: oldName, to: bot.name });
					editing = bot.name;
					titleEl.textContent = i18n("Edit {name}", { name: bot.name });
				}
				await invoke("save_bot", { bot });
				await ops.savePlan(bot.name, work.routines, editRoutines);
				editRoutines = work.routines;
			} catch (err) {
				errEl.textContent = typeof err === "string" ? err : i18n("Could not save bot");
				return null;
			}
			for (const [tid, b] of threadBots) if (b.name === bot.name || (oldName && b.name === oldName)) threadBots.set(tid, botRunProfile(bot));
			updateBotChip();
			return bot;
		}

		document.querySelector("#m-bots")?.addEventListener("click", async () => {
			showGallery();
			const how = document.querySelector("#bs-how");
			if (how && !how.dataset.wired) {
				how.dataset.wired = "1";
				how.open = prefs.get("botsHowClosed", "1") !== "1";
				how.addEventListener("toggle", () => prefs.set("botsHowClosed", how.open ? "0" : "1"));
			}
			renderTemplates();
			await renderBotsList();
			overlay.hidden = false;
			botSearch.focus();
			void ops.refreshQueue();
			void ops.refreshBoard();
			ops.refreshOverview().then(() => {
				if (!overlay.hidden && !gallery.hidden) void renderBotsList();
			});
		});
		document.querySelector("#bs-activity-back")?.addEventListener("click", showGallery);
		document.querySelector("#bs-activity-close")?.addEventListener("click", close);
		document.querySelector("#bots-close")?.addEventListener("click", close);
		document.querySelector("#bots-close-2")?.addEventListener("click", close);
		document.querySelector("#bot-cancel")?.addEventListener("click", showGallery);
		overlay?.addEventListener("mousedown", (event) => {
			if (event.target === overlay) close();
		});
		document.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || overlay.hidden) return;
			event.preventDefault();
			if (!form.hidden || !activity.hidden) showGallery();
			else close();
		});
		const leaveBot = () => {
			const activeThreadId = getActiveThreadId();
			const sid = getThreads().tabs.find((t) => t.id === activeThreadId)?.sessionId;
			if (sid) forgetBotSession(sid);
			threadBots.delete(activeThreadId);
			updateBotChip();
		};
		document.querySelector("#active-bot-chip")?.addEventListener("click", async (event) => {
			event.stopPropagation();
			const chip = event.currentTarget;
			const current = threadBots.get(getActiveThreadId())?.name;
			let bots = [];
			try { bots = await invoke("list_bots"); } catch {}
			botCache = bots;
			getOpenSessionMenu()(chip, [
				...bots.filter((b) => b.name !== current).map((b) => ({ label: i18n("Switch to {name}", { name: b.name }), run: () => attachBot(b) })),
				{ label: i18n("Manage bots…"), run: () => document.querySelector("#m-bots")?.click() },
				{ label: i18n("Leave {name}", { name: current }), danger: true, run: leaveBot },
			]);
		});
		window.__nakataAttachBot = attachBot;
		form?.addEventListener("submit", async (event) => {
			event.preventDefault();
			if (await save()) {
				showGallery();
				await renderBotsList();
			}
		});
		document.querySelector("#bot-save-chat")?.addEventListener("click", async () => {
			const bot = await save();
			if (bot) openBotChat(bot);
		});
		delBtn?.addEventListener("click", async () => {
			if (!editing) return;
			if (!deleteArmed) {
				deleteArmed = true;
				delBtn.textContent = `Delete ${editing}?`;
				delBtn.classList.add("armed");
				return;
			}
			try {
				await invoke("delete_bot", { name: editing });
			} catch (err) {
				errEl.textContent = typeof err === "string" ? err : "Could not delete bot";
				return;
			}
			forgetBotSessions(editing);
			for (const [tid, b] of [...threadBots]) if (b.name === editing) threadBots.delete(tid);
			updateBotChip();
			showGallery();
			await renderBotsList();
		});
	}

	// ---- Nakata mascot in empty state -------------------------------------
	{
		const empty = document.querySelector("#empty-state");
		if (empty) {
			const wrap = document.createElement("div");
			wrap.className = "nk-mascot";
			const mascot = createOrb({ size: 92, color: NAKATA_ORB_COLOR, expression: "neutral", follow: true });
			wrap.append(mascot.el);
			empty.prepend(wrap);
			let idle = null;
			let asleep = false;
			const doze = () => {
				clearTimeout(idle);
				idle = setTimeout(() => {
					mascot.set("sleepy");
					idle = setTimeout(() => {
						mascot.set("sleeping");
						asleep = true;
					}, 30000);
				}, 45000);
			};
			const wake = () => {
				if (asleep) {
					asleep = false;
					mascot.set("surprised");
					setTimeout(() => mascot.set("neutral"), 900);
				} else if (mascot.expression === "sleepy") mascot.set("neutral");
				doze();
			};
			window.addEventListener("pointermove", wake, { passive: true });
			window.addEventListener("keydown", wake);
			input?.addEventListener("input", () => {
				if (!asleep && input.value.trim()) mascot.set("attentive");
				else if (!input.value.trim()) mascot.set("neutral");
			});
			mascot.el._orb = mascot;
			const glance = () => {
				setTimeout(() => {
					if (!asleep && wrap.isConnected && !wrap.closest("[hidden]") && mascot.expression === "neutral") {
						const pick = ["curious", "wink", "happy", "attentive", "excited"][Math.floor(Math.random() * 5)];
						mascot.set(pick);
						setTimeout(() => mascot.expression === pick && mascot.set("neutral"), 1300);
					}
					glance();
				}, 9000 + Math.random() * 12000);
			};
			glance();
			doze();
		}
	}

	// ---- Self-improving bots & faces --------------------------------------
	async function refreshBotProfile(threadId) {
		const bound = threadBots.get(threadId);
		if (!bound) return null;
		try {
			const fresh = await invoke("get_bot", { name: bound.name });
			const profile = botRunProfile(fresh);
			for (const [tid, b] of threadBots) if (b.name === fresh.name) threadBots.set(tid, profile);
			return fresh;
		} catch {
			return null;
		}
	}

	function showLearnToast(threadId, name, text) {
		let el = document.querySelector("#learn-toast");
		if (!el) {
			el = document.createElement("div");
			el.id = "learn-toast";
			el.className = "learn-toast";
			el.setAttribute("role", "status");
			document.body.append(el);
		}
		el.replaceChildren();
		const face = createOrb({ size: 20, color: threadBots.get(threadId)?.color || NAKATA_ORB_COLOR, expression: "happy", blink: false });
		const msg = document.createElement("span");
		const strong = document.createElement("strong");
		strong.textContent = i18n("{name} learned", { name });
		msg.append(strong, document.createTextNode(` ${text}`));
		const undo = document.createElement("button");
		undo.type = "button";
		undo.textContent = "Undo";
		undo.addEventListener("click", async () => {
			try {
				const bot = await invoke("get_bot", { name });
				const lessons = (bot.lessons || []).filter((l) => l.text.trim().toLowerCase() !== text.trim().toLowerCase());
				await invoke("bot_set_lessons", { name, lessons });
				await refreshBotProfile(threadId);
				msg.textContent = `${name} forgot it.`;
				undo.remove();
				face.set("sad");
			} catch {
				msg.textContent = "Couldn't undo.";
			}
			clearTimeout(learnToastTimer);
			learnToastTimer = setTimeout(() => (el.hidden = true), 2200);
		});
		el.append(face.el, msg, undo);
		el.hidden = false;
		clearTimeout(learnToastTimer);
		learnToastTimer = setTimeout(() => {
			el.hidden = true;
			face.destroy();
		}, 9000);
	}

	async function teachBot(threadId, text, source) {
		const bot = threadBots.get(threadId);
		if (!bot) return;
		try {
			await invoke("bot_learn", { name: bot.name, text, source });
			await refreshBotProfile(threadId);
			botMood(threadId, "happy");
			showLearnToast(threadId, bot.name, text);
		} catch (err) {
			botMood(threadId, "sad");
			showToast(typeof err === "string" ? err : i18n("Couldn't teach the bot"));
		}
	}

	function onReplyFeedback(index, value, row) {
		const threadId = getActiveThreadId();
		const bot = threadBots.get(threadId);
		row.querySelector(".teach-box")?.remove();
		if (!bot || !value) return;
		const scored = bot.lessons || [];
		if (scored.length) void invoke("bot_lesson_feedback", { name: bot.name, texts: scored, outcome: value }).then(() => refreshBotProfile(threadId)).catch(() => {});
		if (value === "up") {
			botMood(threadId, "happy");
			setTimeout(() => getReplyOrb()?.set("wink"), 700);
			return;
		}
		botMood(threadId, "sad");
		if (bot.learn === false) return;
		const box = document.createElement("form");
		box.className = "teach-box";
		const field = document.createElement("input");
		field.placeholder = i18n("What should {name} do differently? (optional)", { name: bot.name });
		field.autocomplete = "off";
		const learn = document.createElement("button");
		learn.type = "submit";
		learn.textContent = i18n("Teach");
		const skip = document.createElement("button");
		skip.type = "button";
		skip.className = "ghost";
		skip.textContent = i18n("Skip");
		box.append(field, learn, skip);
		row.after(box);
		field.focus();
		const messages = getStateMessages();
		const reply = messages[index]?.text || "";
		let user = "";
		for (let i = index - 1; i >= 0; i--) {
			if (messages[i].role === "user") {
				user = messages[i].text;
				break;
			}
		}
		skip.addEventListener("click", () => box.remove());
		box.addEventListener("submit", async (event) => {
			event.preventDefault();
			const note = field.value.trim();
			box.classList.add("busy");
			field.disabled = learn.disabled = skip.disabled = true;
			learn.textContent = i18n("Reflecting…");
			botMood(threadId, "thinking");
			let rule = null;
			try {
				rule = await invoke("bot_reflect", { name: bot.name, user, reply, note, model: getThreadModel(threadId) });
			} catch {}
			box.remove();
			if (rule) await teachBot(threadId, rule, "reflection");
			else if (note) await teachBot(threadId, note, "feedback");
			else {
				botMood(threadId, "curious");
				showToast(i18n("{name} noted the feedback", { name: bot.name }));
			}
		});
	}

	input?.addEventListener("input", () => {
		const activeThreadId = getActiveThreadId();
		const bot = threadBots.get(activeThreadId);
		if (!bot || isActiveRunnerRunning()) return;
		const face = input.value.trim() ? "attentive" : botLook(bot).face;
		for (const orb of [heroOrb, chipOrb]) orb?.set(face);
	});

	async function maybeLearnFromCorrection(threadId, prompt) {
		const bot = threadBots.get(threadId);
		if (!bot || bot.learn === false || !isCorrectionPrompt(prompt)) return;
		const tab = getThreads().tabs.find((t) => t.id === threadId);
		const msgs = tab?.state?.messages ?? [];
		let replyAt = -1;
		for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "assistant") { replyAt = i; break; }
		if (replyAt < 0) return;
		const key = `${threadId}:${replyAt}`;
		if (learnedFromTurn.has(key)) return;
		learnedFromTurn.add(key);
		let user = "";
		for (let i = replyAt - 1; i >= 0; i--) if (msgs[i].role === "user") { user = msgs[i].text; break; }
		botMood(threadId, "surprised");
		try {
			const rule = await invoke("bot_reflect", { name: bot.name, user, reply: msgs[replyAt].text, note: prompt, model: getThreadModel(threadId) });
			if (rule) await teachBot(threadId, rule, "reflection");
		} catch {}
	}

	function allFaces(threadId) {
		const bound = threadBots.has(threadId);
		return [getPendingOrb(), ...(bound ? [heroOrb, chipOrb, getReplyOrb()] : [])].filter(Boolean);
	}

	function faceFlash(expr, threadId = getActiveThreadId(), ms = 1800) {
		if (threadId !== getActiveThreadId()) return;
		for (const orb of allFaces(threadId)) {
			const before = orb.expression;
			orb.set(expr);
			clearTimeout(faceTimers.get(orb));
			faceTimers.set(orb, setTimeout(() => orb.expression === expr && orb.set(before === expr ? "neutral" : before), ms));
		}
		if (threadBots.has(threadId)) botMood(threadId, expr);
	}

	function reactToTool(runId, event) {
		const threadId = getRunOwner(runId) ?? getActiveThreadId();
		if (event.type === "tool_call") return;
		const failed = Boolean(event.isError ?? event.is_error);
		const streak = failed ? (toolErrorStreak.get(threadId) ?? 0) + 1 : 0;
		toolErrorStreak.set(threadId, streak);
		if (!failed) return;
		faceFlash(streak >= 2 ? "angry" : "surprised", threadId, streak >= 2 ? 2200 : 1400);
	}

	// Orb poke listener
	{
		const pokes = [];
		document.addEventListener("click", (event) => {
			const orbEl = event.target instanceof Element ? event.target.closest("svg.bot-orb") : null;
			if (!orbEl || orbEl.closest(".bs-overlay, #active-bot-chip")) return;
			const orb = orbEl._orb ?? [getPendingOrb(), getReplyOrb(), heroOrb, chipOrb].find((o) => o?.el === orbEl);
			if (!orb) return;
			const now = Date.now();
			pokes.push(now);
			while (pokes.length && now - pokes[0] > 1600) pokes.shift();
			const before = orb.expression === "angry" || orb.expression === "wink" ? "neutral" : orb.expression;
			orb.set(pokes.length >= 4 ? "angry" : "wink");
			clearTimeout(faceTimers.get(orb));
			faceTimers.set(orb, setTimeout(() => orb.set(before), pokes.length >= 4 ? 1800 : 900));
		});
	}

	// @mention autocomplete
	{
		const box = document.createElement("div");
		box.className = "bot-mention";
		box.hidden = true;
		box.setAttribute("role", "listbox");
		document.querySelector("#prompt-form")?.append(box);
		let items = [];
		let active = 0;
		const refresh = async () => {
			try { botCache = await invoke("list_bots"); } catch {}
		};
		void refresh();
		const close = () => {
			box.hidden = true;
			items = [];
		};
		const pick = (bot) => {
			input.value = input.value.replace(/^@[A-Za-z0-9_-]*\s?/, `@${bot.name} `);
			resizeInput();
			close();
			input.focus();
		};
		const paint = () => {
			box.replaceChildren();
			items.forEach((bot, i) => {
				const row = document.createElement("button");
				row.type = "button";
				row.className = `bot-mention-row${i === active ? " on" : ""}`;
				const name = document.createElement("strong");
				name.textContent = bot.name;
				const desc = document.createElement("small");
				desc.textContent = bot.description || "";
				row.append(botAvatar(bot, "xs", { blink: false }), name, desc);
				row.addEventListener("mousedown", (e) => {
					e.preventDefault();
					pick(bot);
				});
				box.append(row);
			});
			box.hidden = items.length === 0;
		};
		input?.addEventListener("input", () => {
			const m = input.value.match(/^@([A-Za-z0-9_-]*)$/);
			if (!m) return close();
			if (!botCache.length) void refresh().then(() => input.dispatchEvent(new Event("input")));
			const q = m[1].toLowerCase();
			items = botCache.filter((b) => b.name.toLowerCase().startsWith(q)).slice(0, 6);
			active = 0;
			paint();
		});
		input?.addEventListener(
			"keydown",
			(event) => {
				if (box.hidden || !items.length) return;
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					event.stopImmediatePropagation();
					active = (active + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
					paint();
				} else if (event.key === "Tab" || event.key === "Enter") {
					event.preventDefault();
					event.stopImmediatePropagation();
					pick(items[active]);
				} else if (event.key === "Escape") {
					event.stopImmediatePropagation();
					close();
				}
			},
			true,
		);
		input?.addEventListener("blur", () => setTimeout(close, 120));
	}

	return {
		threadBots,
		getBotCache: () => botCache,
		setBotCache: (next) => { botCache = next; },
		botSessionMap,
		invalidateBotSessionMap,
		rememberBotForThread,
		forgetBotSession,
		forgetBotSessions,
		restoreBotForSession,
		botMood,
		updateBotChip,
		refreshBotProfile,
		teachBot,
		onReplyFeedback,
		maybeLearnFromCorrection,
		faceFlash,
		reactToTool,
	};
}
