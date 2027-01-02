import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preview as resumePreview } from "../commands/builtin/resume.ts";
import { appendMessage, createSession } from "../session/store.ts";
import type { ParsedKey } from "../termio/parse-keypress.ts";
import { mapKey } from "./keymap.ts";
import {
	activeSessionPickerTab,
	clipSearchSnippet,
	filteredSessionPanelItems,
	filteredSessionPickerItems,
	handleSessionPickerKey,
	matchedSessionItems,
	matchedSessionPickerItems,
	matchSessionQuery,
	normalizeSessionSearchText,
	selectedSessionPickerItem,
	sessionPickerPageInfo,
} from "./session-panel-model.ts";
import {
	clearSessionSearchIndexCache,
	extractSessionSearchEntries,
	hydrateSessionSearchIndex,
} from "./session-search-index.ts";
import { createOverlayKeyHandler, type OverlayKeyDeps } from "./shared/overlay-keys.ts";
import { createSubmitHandler, type SubmitDeps } from "./shared/submit-handler.ts";
import { getTheme } from "./shared/theme.ts";
import { startupContinueRequested, startupResumeRequest } from "./startup-resume.ts";
import { renderSessionConflict, renderSessionPicker } from "./view-panels.ts";
import type { SessionConflictView, SessionPickerRow, SessionPickerView } from "./view-state.ts";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("session search: sentences, keywords, Turkish diacritics, and shortcuts", () => {
	const rows: SessionPickerRow[] = [
		{
			id: "aaaa1111-0000-4000-8000-000000000001",
			seq: 11,
			title: "Nakata Mobile Voice Screen",
			label: "Nakata Mobile Voice Screen",
			firstUserLine: "nakata mobile sesli ekran transkripti",
			date: "11-20 07:05",
			age: "2m",
			source: "local",
			searchEntries: [
				{
					role: "user",
					display: "Tüm transkripti sesli ekrana atmasın, direkt sohbete atsın.",
					norm: normalizeSessionSearchText("Tüm transkripti sesli ekrana atmasın, direkt sohbete atsın."),
				},
				{
					role: "assistant",
					display: "Anlık cümle cümle altyazı ve yalın sayaç ekledim.",
					norm: normalizeSessionSearchText("Anlık cümle cümle altyazı ve yalın sayaç ekledim."),
				},
			],
		},
		{
			id: "bbbb2222-0000-4000-8000-000000000002",
			seq: 42,
			title: "Payment webhook retry loop",
			label: "Payment webhook retry loop",
			firstUserLine: "debug stripe webhook signature failure",
			date: "11-19 20:10",
			age: "11h",
			source: "local",
			searchEntries: [
				{
					role: "user",
					display: "Why does the Stripe webhook retry loop time out after 30s?",
					norm: normalizeSessionSearchText("Why does the Stripe webhook retry loop time out after 30s?"),
				},
				{
					role: "assistant",
					display: "The idempotency lock held across HTTP calls caused deadlocks.",
					norm: normalizeSessionSearchText("The idempotency lock held across HTTP calls caused deadlocks."),
				},
			],
		},
		{
			id: "cccc3333-0000-4000-8000-000000000003",
			seq: 7,
			label: "Nakata CLI Resume Picker",
			firstUserLine: "nakata cli resume kismini agydeki gibi yapalim",
			date: "11-18 14:00",
			age: "2d",
			source: "local",
			searchEntries: [
				{
					role: "user",
					display: "Kısayol cümle ve kelimelerle de konuşmayı bulabilsin.",
					norm: normalizeSessionSearchText("Kısayol cümle ve kelimelerle de konuşmayı bulabilsin."),
				},
			],
		},
	];

	test("matches Turkish sentences across diacritics and punctuation", () => {
		const res = matchedSessionPickerItems({ sessions: rows, query: "tum transkripti sesli ekrana atmasin direkt sohbete" });
		expect(res.map((m) => m.item.id)).toEqual([rows[0]!.id]);
		expect(res[0]!.match.inTranscript).toBe(true);
		expect(res[0]!.match.source).toBe("you");
		expect(res[0]!.match.tier).toBe(1);
	});

	test("matches multi-word keywords across different turns in a conversation", () => {
		const res = matchedSessionPickerItems({ sessions: rows, query: "stripe deadlocks" });
		expect(res.map((m) => m.item.id)).toEqual([rows[1]!.id]);
		expect(res[0]!.match.tier).toBe(3);
	});

	test("matches shortcuts, acronyms, word prefixes, and compact fuzzy spellings", () => {
		// Acronym / initialism: "nmvs" -> Nakata Mobile Voice Screen
		expect(filteredSessionPickerItems({ sessions: rows, query: "nmvs" }).map((r) => r.id)).toEqual([rows[0]!.id]);
		// Word-prefix shortcut: "cli res" -> Nakata CLI Resume Picker
		expect(filteredSessionPickerItems({ sessions: rows, query: "cli res" }).map((r) => r.id)).toEqual([rows[2]!.id]);
		// Compact prefix compound: "nakmob" -> Nakata Mobile
		expect(filteredSessionPickerItems({ sessions: rows, query: "nakmob" }).map((r) => r.id)).toEqual([rows[0]!.id]);
		// Tight fuzzy word: "rsme" -> Resume
		expect(filteredSessionPickerItems({ sessions: rows, query: "rsme" }).map((r) => r.id)).toEqual([rows[2]!.id]);
	});

	test("supports query operator shortcuts (#seq, title:, you:, ai:, id:)", () => {
		expect(filteredSessionPickerItems({ sessions: rows, query: "#42" }).map((r) => r.id)).toEqual([rows[1]!.id]);
		expect(filteredSessionPickerItems({ sessions: rows, query: "title:webhook" }).map((r) => r.id)).toEqual([rows[1]!.id]);
		expect(filteredSessionPickerItems({ sessions: rows, query: "you:transkripti" }).map((r) => r.id)).toEqual([rows[0]!.id]);
		expect(filteredSessionPickerItems({ sessions: rows, query: "ai:deadlocks" }).map((r) => r.id)).toEqual([rows[1]!.id]);
		expect(filteredSessionPickerItems({ sessions: rows, query: "ai:transkripti" })).toEqual([]);
		expect(filteredSessionPickerItems({ sessions: rows, query: "id:cccc3333" }).map((r) => r.id)).toEqual([rows[2]!.id]);
	});

	test("ranks exact header matches above transcript and shortcut matches", () => {
		const hitHeader = matchSessionQuery(rows[2]!, "nakata cli");
		const hitTranscript = matchSessionQuery(rows[0]!, "yalin sayac");
		const hitShortcut = matchSessionQuery(rows[0]!, "nmvs");
		expect(hitHeader?.tier).toBe(0);
		expect(hitTranscript?.tier).toBe(1);
		expect(hitShortcut?.tier).toBe(4);
	});

	test("clips long transcript snippets cleanly around the matched term", () => {
		const long = `${"a".repeat(80)} idempotency lock held across HTTP calls ${"b".repeat(80)}`;
		const clip = clipSearchSnippet(long, "idempotency lock", 64);
		expect(clip).toContain("idempotency lock");
		expect(clip.length).toBeLessThanOrEqual(66);
	});
});

describe("agy-style SessionPicker navigation, paging, tabs, F2 rename, F4 delete, and import", () => {
	function makePicker(): SessionPickerView {
		const sessions: SessionPickerRow[] = Array.from({ length: 12 }, (_, i) => ({
			id: `sess-${String(i + 1).padStart(2, "0")}`,
			seq: i + 1,
			title: `Conversation ${i + 1}`,
			label: `Conversation ${i + 1}`,
			source: "local",
			cwd: "/tmp/proj-a",
			date: "11-20 07:00",
			age: `${i + 1}m`,
		}));
		return {
			sessions,
			allSessions: [
				{
					id: "other-1",
					seq: 9,
					title: "Other repo fix",
					label: "Other repo fix",
					source: "local",
					cwd: "/tmp/proj-b",
					workspaceLabel: "proj-b",
				},
			],
			externalSessions: [
				{
					id: "ext-claude-1",
					title: "Claude architecture thread",
					label: "Claude architecture thread",
					source: "claude",
					workspaceLabel: "proj-a",
				},
			],
			tab: "local",
			selected: 0,
			query: "",
			pageSize: 5,
			rows: 22,
			cols: 110,
		};
	}

	test("←/→ pages through conversation blocks and Esc clears search before closing", () => {
		const p = makePicker();
		expect(sessionPickerPageInfo(p, p.sessions.length).page).toBe(0);
		handleSessionPickerKey(p, "\x1b[C"); // Right -> page 2
		expect(p.selected).toBe(5);
		expect(sessionPickerPageInfo(p, p.sessions.length).page).toBe(1);
		handleSessionPickerKey(p, "\x1b[D"); // Left -> page 1
		expect(p.selected).toBe(0);

		// Type to filter -> Esc clears search first, second Esc closes picker
		handleSessionPickerKey(p, "Conversation 11");
		expect(filteredSessionPickerItems(p).map((s) => s.id)).toEqual(["sess-11"]);
		expect(handleSessionPickerKey(p, "\x1b").close).toBeUndefined();
		expect(p.query).toBe("");
		expect(handleSessionPickerKey(p, "\x1b").close).toBe(true);
	});

	test("Tab cycles local -> all -> external tabs and external Enter requires import confirmation", () => {
		const p = makePicker();
		expect(activeSessionPickerTab(p)).toBe("local");
		expect(handleSessionPickerKey(p, "\t").tabChanged).toBe(true);
		expect(activeSessionPickerTab(p)).toBe("all");
		expect(selectedSessionPickerItem(p)?.id).toBe("other-1");
		expect(handleSessionPickerKey(p, "\t").tabChanged).toBe(true);
		expect(activeSessionPickerTab(p)).toBe("external");
		expect(selectedSessionPickerItem(p)?.id).toBe("ext-claude-1");

		// Submit on external arms [Import this conversation? (y/n)], then y confirms
		const imported: Array<{ source: string; id: string }> = [];
		let live: SessionPickerView | null = p;
		const submit = createSubmitHandler({
			setTranscriptScroll: () => {},
			getInputText: () => "",
			getReverseSearch: () => null,
			getBtwOverlay: () => null,
			getAnswerOverlay: () => null,
			getModelPicker: () => null,
			getEffortPicker: () => null,
			getSkillPicker: () => null,
			getThemePicker: () => null,
			getSessionPicker: () => live,
			setSessionPicker: (v: SessionPickerView | null) => { live = v; },
			getSessionPanel: () => null,
			importExternalSession: (source: "claude" | "codex" | "hermes", id: string) => imported.push({ source, id }),
			requestRender: () => {},
		} as unknown as SubmitDeps);
		submit();
		expect(p.confirmImport?.id).toBe("ext-claude-1");
		const renderedConfirm = renderSessionPicker(p, 110, getTheme("obsidian")).map(stripAnsi).join("\n");
		expect(renderedConfirm).toContain("[Import? (y/n)]");
		submit();
		expect(imported).toEqual([{ source: "claude", id: "ext-claude-1" }]);
		expect(live).toBeNull();
	});

	test("F2 renames inline and F4 confirms and deletes safely via overlay/submit controllers", () => {
		const p = makePicker();
		let live: SessionPickerView | null = p;
		const renamed: Array<{ id: string; title: string; cwd: string }> = [];
		const deleted: Array<{ id: string; cwd: string }> = [];

		const overlayHandler = createOverlayKeyHandler({
			getReverseSearch: () => null,
			getBtwOverlay: () => null,
			getAnswerOverlay: () => null,
			getThemePicker: () => null,
			getModelPicker: () => null,
			getEffortPicker: () => null,
			getHelpPanel: () => null,
			getSessionPicker: () => live,
			setSessionPicker: (v: SessionPickerView | null) => { live = v; },
			getSessionPanel: () => null,
			getInsightsPanel: () => null,
			getWirePicker: () => null,
			getWireInbox: () => null,
			getDiffViewer: () => null,
			getPermission: () => null,
			getQuestion: () => null,
			deleteSession: (id: string, cwd: string) => deleted.push({ id, cwd }),
			getCwd: () => "/tmp/proj-a",
			requestRender: () => {},
		} as unknown as OverlayKeyDeps);

		const submitHandler = createSubmitHandler({
			setTranscriptScroll: () => {},
			getInputText: () => "",
			getReverseSearch: () => null,
			getBtwOverlay: () => null,
			getAnswerOverlay: () => null,
			getModelPicker: () => null,
			getEffortPicker: () => null,
			getSkillPicker: () => null,
			getThemePicker: () => null,
			getSessionPicker: () => live,
			setSessionPicker: (v: SessionPickerView | null) => { live = v; },
			getSessionPanel: () => null,
			renameSession: (id: string, title: string, cwd: string) => {
				renamed.push({ id, title, cwd });
				return title.trim();
			},
			deleteSession: (id: string, cwd: string) => deleted.push({ id, cwd }),
			getCwd: () => "/tmp/proj-a",
			requestRender: () => {},
		} as unknown as SubmitDeps);

		// F2 -> edit -> Enter saves new title
		overlayHandler({ type: "overlay-key", key: "\x1bOQ" });
		expect(p.renaming?.draft).toBe("Conversation 1");
		overlayHandler({ type: "overlay-key", key: "\x15" });
		overlayHandler({ type: "overlay-key", key: "Voice fixes" });
		const renderedRename = renderSessionPicker(p, 110, getTheme("obsidian")).map(stripAnsi).join("\n");
		expect(renderedRename).toContain("[Voice fixes▎]");
		submitHandler();
		expect(renamed).toEqual([{ id: "sess-01", title: "Voice fixes", cwd: "/tmp/proj-a" }]);
		expect(p.sessions[0]!.title).toBe("Voice fixes");
		expect(p.renaming).toBeNull();

		// F4 -> [Delete? (y/n)] -> y removes session
		overlayHandler({ type: "overlay-key", key: "\x1bOS" });
		expect(p.confirmDelete?.id).toBe("sess-01");
		const renderedDel = renderSessionPicker(p, 110, getTheme("obsidian")).map(stripAnsi).join("\n");
		expect(renderedDel).toContain("[Delete? (y/n)]");
		overlayHandler({ type: "overlay-key", key: "y" });
		expect(deleted).toEqual([{ id: "sess-01", cwd: "/tmp/proj-a" }]);
		expect(p.sessions.some((s) => s.id === "sess-01")).toBe(false);
	});
});

describe("keymap & CLI startup flags for agy-style resume", () => {
	const key = (over: Partial<ParsedKey>): ParsedKey => ({
		kind: "key",
		name: "",
		ctrl: false,
		meta: false,
		shift: false,
		option: false,
		super: false,
		sequence: "",
		raw: "",
		fn: false,
		isPasted: false,
		...over,
	});

	test("Alt+R opens resume picker, and overlay forwards F2/F4/Ctrl+E/Ctrl+D/Ctrl+U", () => {
		const idle = { busy: false, overlay: false, empty: true };
		const overlay = { busy: false, overlay: true, empty: true };
		expect(mapKey(key({ meta: true, sequence: "\x1br" }), idle)).toEqual({ type: "open-resume-picker" });
		expect(mapKey(key({ name: "f2", fn: true }), overlay)).toEqual({ type: "overlay-key", key: "\x1bOQ" });
		expect(mapKey(key({ name: "f4", fn: true }), overlay)).toEqual({ type: "overlay-key", key: "\x1bOS" });
		expect(mapKey(key({ name: "e", ctrl: true }), overlay)).toEqual({ type: "overlay-key", key: "\x05" });
		expect(mapKey(key({ name: "d", ctrl: true }), overlay)).toEqual({ type: "overlay-key", key: "\x04" });
		expect(mapKey(key({ name: "u", ctrl: true }), overlay)).toEqual({ type: "overlay-key", key: "\x15" });
	});

	test("startupResumeRequest supports --resume/-r/--conversation with phrases and startupContinueRequested handles -c/--continue", () => {
		expect(startupResumeRequest(["--conversation", "abc123"])).toEqual({
			requested: true,
			index: 0,
			selector: "abc123",
		});
		expect(startupResumeRequest(["-r", "sesli", "ekran", "sayac"])).toEqual({
			requested: true,
			index: 0,
			selector: "sesli ekran sayac",
		});
		expect(startupResumeRequest(["--resume", "@claude", "xyz"])).toEqual({
			requested: true,
			index: 0,
			selector: "@claude",
		});
		expect(startupContinueRequested(["-c"])).toBe(true);
		expect(startupContinueRequested(["--continue"])).toBe(true);
		expect(startupContinueRequested(["--resume"])).toBe(false);
	});
});

describe("background session search indexer", () => {
	const dirs: string[] = [];
	afterEach(() => {
		clearSessionSearchIndexCache();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("extracts user/assistant turns, strips injected blocks, and hydrates asynchronously", async () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-search-home-"));
		const cwd = mkdtempSync(join(tmpdir(), "nakata-search-cwd-"));
		dirs.push(home, cwd);
		const sess = createSession(cwd, home);
		appendMessage(sess, {
			type: "user",
			content: "Fix voice caption streaming\n\n[compiled task context]\nignored noise",
		});
		appendMessage(sess, {
			type: "assistant",
			content: "Switched voice screen to live sentence captions.",
		});
		const target: SessionPickerRow = { id: sess.id, label: "Fix voice", mtimeMs: Date.now(), cwd };
		let updates = 0;
		await new Promise<void>((resolve) => {
			hydrateSessionSearchIndex({
				cwd,
				home,
				sessions: [target],
				isActive: () => true,
				onUpdate: (done, total) => {
					updates++;
					if (done === total) resolve();
				},
			});
		});
		expect(updates).toBe(1);
		expect(target.searchEntries?.length).toBe(2);
		expect(target.searchEntries?.[0]?.display).toBe("Fix voice caption streaming");
		expect(filteredSessionPanelItems({
			sessions: [{ id: sess.id, mtimeMs: target.mtimeMs!, firstUserLine: "Fix voice", searchEntries: target.searchEntries }],
			filter: "live sentence captions",
		})).toHaveLength(1);
		expect(extractSessionSearchEntries([]).length).toBe(0);
	});
});

describe("concurrent-session fork conflict prompt & preview cleanup", () => {
	test("renderSessionConflict displays PID/tty, fork-first options, and activeHolder badge in picker", () => {
		const conflict: SessionConflictView = {
			id: "abcdef12-3456-4789-8abc-def012345678",
			cwd: "/Users/example/repo",
			seq: 42,
			label: "Nakata CLI Resume Picker",
			holderPid: 54321,
			holderTty: "ttys004",
			holderStartedAt: Date.now() - 120_000,
			selected: 0,
		};
		const rendered = renderSessionConflict(conflict, 90, getTheme("obsidian")).map(stripAnsi).join("\n");
		expect(rendered).toContain("Session already open in another terminal");
		expect(rendered).toContain("#42");
		expect(rendered).toContain("PID 54321 (ttys004)");
		expect(rendered).toContain("[1] Fork & continue (recommended)");
		expect(rendered).toContain("[2] Attach anyway");
		expect(rendered).toContain("[3] Cancel");

		const picker: SessionPickerView = {
			sessions: [
				{
					id: conflict.id,
					seq: 42,
					label: "Nakata CLI Resume Picker",
					date: "11-20 11:00",
					age: "2m",
					source: "local",
					activeHolder: { pid: 54321, tty: "ttys004" },
				},
			],
			selected: 0,
			cols: 120,
			rows: 22,
		};
		const pickerOut = renderSessionPicker(picker, 120, getTheme("obsidian")).map(stripAnsi).join("\n");
		expect(pickerOut).toContain("[open] Nakata CLI Resume Picker");
		expect(pickerOut).toContain("Live: open in PID 54321 (ttys004)");
		expect(pickerOut).toContain("prompts to fork");
	});

	test("overlay-keys & submit-handler dispatch fork/attach/cancel shortcuts and arrow selection", () => {
		const choices: Array<"fork" | "attach" | "cancel"> = [];
		let live: SessionConflictView | null = {
			id: "abcdef12-3456-4789-8abc-def012345678",
			cwd: "/Users/example/repo",
			label: "Test",
			holderPid: 1111,
			selected: 0,
		};
		const overlay = createOverlayKeyHandler({
			getReverseSearch: () => null,
			getBtwOverlay: () => null,
			getAnswerOverlay: () => null,
			getThemePicker: () => null,
			getModelPicker: () => null,
			getEffortPicker: () => null,
			getHelpPanel: () => null,
			getSessionConflict: () => live,
			resolveSessionConflict: (c: "fork" | "attach" | "cancel") => choices.push(c),
			getSessionPicker: () => null,
			getSessionPanel: () => null,
			getInsightsPanel: () => null,
			getWirePicker: () => null,
			getWireInbox: () => null,
			getDiffViewer: () => null,
			getPermission: () => null,
			getQuestion: () => null,
			requestRender: () => {},
		} as unknown as OverlayKeyDeps);
		const submit = createSubmitHandler({
			setTranscriptScroll: () => {},
			getInputText: () => "",
			getReverseSearch: () => null,
			getBtwOverlay: () => null,
			getAnswerOverlay: () => null,
			getModelPicker: () => null,
			getEffortPicker: () => null,
			getSkillPicker: () => null,
			getThemePicker: () => null,
			getSessionConflict: () => live,
			resolveSessionConflict: (c: "fork" | "attach" | "cancel") => choices.push(c),
			getSessionPicker: () => null,
			getSessionPanel: () => null,
			requestRender: () => {},
		} as unknown as SubmitDeps);

		// Default Enter -> fork
		submit();
		// Down -> index 1 -> Enter -> attach
		overlay({ type: "overlay-key", key: "\x1b[B" });
		expect(live.selected).toBe(1);
		submit();
		// Quick hotkeys: f, a, n, Esc, 1, 2, 3
		overlay({ type: "overlay-key", key: "f" });
		overlay({ type: "overlay-key", key: "a" });
		overlay({ type: "overlay-key", key: "n" });
		overlay({ type: "overlay-key", key: "\x1b" });
		overlay({ type: "overlay-key", key: "1" });
		overlay({ type: "overlay-key", key: "2" });
		overlay({ type: "overlay-key", key: "3" });
		expect(choices).toEqual([
			"fork",
			"attach",
			"fork",
			"attach",
			"cancel",
			"cancel",
			"fork",
			"attach",
			"cancel",
		]);
		live = null;
	});

	test("resume preview() strips injected dynamic context blocks", () => {
		const raw = JSON.stringify({
			type: "user",
			content: "Fix auth redirect\n\n[dynamic task context]\nmode=auto\n[standing user preferences]\nfoo",
		});
		expect(resumePreview(raw)).toBe("Fix auth redirect");
	});
});

describe("session search cache invalidation & edge parity", () => {
	test("invalidates WeakMap cache on in-place searchEntries.push() and workState.push()", () => {
		const item = {
			id: "sess-mutate-1",
			seq: 42,
			title: "Initial title",
			workState: ["goal one"],
			searchEntries: [
				{ role: "user", display: "hello world", norm: "hello world" },
			] as Array<{ role: "user" | "assistant"; display: string; norm: string }>,
		};
		expect(matchedSessionItems([item], "mutated-token")).toEqual([]);
		expect(matchedSessionItems([item], "second-goal")).toEqual([]);

		item.searchEntries.push({
			role: "assistant",
			display: "found mutated-token here",
			norm: "found mutated-token here",
		});
		const afterPush = matchedSessionItems([item], "mutated-token");
		expect(afterPush.length).toBe(1);
		expect(afterPush[0]?.match.tier).toBe(1);
		expect(afterPush[0]?.match.messageNumber).toBe(2);

		item.workState.push("second-goal");
		const afterGoalPush = matchedSessionItems([item], "second-goal");
		expect(afterGoalPush.length).toBe(1);
		expect(afterGoalPush[0]?.match.tier).toBe(0);
	});

	test("preserves Turkish folding, punctuation qLoose, and scoped id:/#seq/@source filters", () => {
		const trItem = {
			id: "abc-999-xyz",
			seq: 77,
			source: "claude" as const,
			title: "Şirket İstatistikleri (2026)",
			firstUserLine: "Öğrenci başarısı, %95!",
		};
		const localItem = {
			id: "local-111",
			seq: 12,
			source: "local" as const,
			title: "Şirket İstatistikleri",
		};
		// Turkish folding + punctuation loose match
		const trHits = matchedSessionItems([trItem], "ogrenci basarisi 95");
		expect(trHits.length).toBe(1);
		expect(trHits[0]?.match.tier).toBe(0);

		// Scoped @source + id:/#seq
		expect(matchedSessionItems([trItem, localItem], "@claude istatistikleri").map((m) => m.item.id)).toEqual(["abc-999-xyz"]);
		expect(matchedSessionItems([trItem, localItem], "id:abc").map((m) => m.item.id)).toEqual(["abc-999-xyz"]);
		expect(matchedSessionItems([trItem, localItem], "#77").map((m) => m.item.id)).toEqual(["abc-999-xyz"]);
		// title: scope must not match idNorm
		expect(matchedSessionItems([trItem], "title:abc-999-xyz")).toEqual([]);
	});
});
