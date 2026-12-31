import { expect, test } from "bun:test";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { buildActivityStream } from "./activity-model.ts";
import { getTheme } from "./shared/theme.ts";
import { createTranscriptCache, sliceTranscriptLines } from "./transcript-layout.ts";
import { measureSimpleAssistantRowHeight, renderTranscriptRow, renderView, type ViewState } from "./view.ts";

const theme = getTheme("graphite");
const row = (id = "m"): TranscriptRow => ({ id, kind: "assistant", revision: 0, status: "complete", content: "**hello**" });

test("new snapshot objects reuse settled rows while live counters stay fresh", () => {
	let calls = 0;
	const cache = createTranscriptCache((...args) => { calls++; return renderTranscriptRow(...args); });
	const source = row();
	cache.beginFrame([source], 40, theme);
	const first = cache.render(source);
	cache.beginFrame([{ ...source }], 40, theme);
	expect(cache.render({ ...source })).toBe(first);
	expect(calls).toBe(1);
	source.content = "mutated scalar content";
	cache.beginFrame([source], 40, theme);
	expect(cache.render(source)).not.toBe(first);
	expect(calls).toBe(2);
	const live = { ...source, kind: "thinking" as const, status: "live" as const, createdAt: 0 };
	cache.beginFrame([live], 40, theme);
	expect(cache.render(live, 1000)).not.toEqual(cache.render(live, 2000));
});

test("simple assistant row heights reuse scalar snapshots and invalidate on content or layout context", () => {
	const cache = createTranscriptCache(renderTranscriptRow);
	const source = row("height");
	let measures = 0;
	const measure = (height: number) => () => { measures++; return height; };

	cache.beginFrame([source], 40, theme);
	expect(cache.measure(source, measure(3))).toBe(3);
	cache.endFrame();

	cache.beginFrame([{ ...source }], 40, theme);
	expect(cache.measure({ ...source }, measure(4))).toBe(3);
	cache.endFrame();
	expect(measures).toBe(1);

	const changed = { ...source, content: "different content" };
	cache.beginFrame([changed], 40, theme);
	expect(cache.measure(changed, measure(5))).toBe(5);
	cache.endFrame();

	cache.beginFrame([changed], 80, theme);
	expect(cache.measure(changed, measure(6))).toBe(6);
	cache.endFrame();
	expect(measures).toBe(3);
});

test("same-revision nested updates invalidate an independent row snapshot", () => {
	const cache = createTranscriptCache(renderTranscriptRow);
	const source: TranscriptRow = { ...row(), kind: "tool", name: "Plan", planItems: [{ text: "first", status: "pending" }] };
	cache.beginFrame([source], 40, theme);
	const before = cache.render(source);
	source.planItems![0]!.status = "completed";
	cache.beginFrame([source], 40, theme);
	expect(cache.render(source)).not.toEqual(before);
	expect(cache.render(source)).toEqual(renderTranscriptRow(source, 40, theme));
});

test("removed rows and oversized output are not retained", () => {
	let calls = 0;
	const cache = createTranscriptCache(() => { calls++; return ["x".repeat(300)]; }, 200);
	cache.beginFrame([row()], 40, theme);
	cache.render(row()); cache.render(row());
	expect(calls).toBe(2);
	const small = createTranscriptCache(() => { calls++; return ["small"]; });
	small.beginFrame([row()], 40, theme); small.render(row());
	small.beginFrame([], 40, theme);
	small.beginFrame([row()], 40, theme); small.render(row());
	expect(calls).toBe(4);
});

test("chunk slicing preserves order and empty lines across boundaries", () => {
	const chunks = [["a", ""], [], ["b", "c"], ["d"]];
	for (let start = 0; start <= 6; start++) for (let end = start; end <= 7; end++) {
		expect(sliceTranscriptLines(chunks, start, end)).toEqual(chunks.flat().slice(start, end));
	}
});

test("renderView measures simple assistant history without rendering off-viewport rows", () => {
	let calls = 0;
	const cache = createTranscriptCache((...args) => { calls++; return renderTranscriptRow(...args); });
	const rows = Array.from({ length: 200 }, (_, i) => ({ ...row(`m${i}`), content: `line ${i}` }));
	const state = { rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp" } as ViewState;
	let measured = 0;
	const viewport = { width: 40, height: 12, theme, transcriptCache: cache, onLayout: ({ maxScroll }: { maxScroll: number }) => { measured = maxScroll; } };
	const first = renderView(state, viewport);
	const firstCalls = calls;
	expect(firstCalls).toBeGreaterThan(0);
	expect(firstCalls).toBeLessThan(rows.length);
	const ceiling = measured;
	const cloned = { ...state, rows: rows.map((r) => ({ ...r })) };
	expect(renderView(cloned, viewport)).toEqual(first);
	renderView({ ...cloned, input: "typing", cursor: 6 }, viewport);
	expect(calls).toBe(firstCalls);
	expect(measured).toBe(ceiling);
	cloned.rows[199]!.content = "updated\n\nlast line";
	const changed = renderView(cloned, viewport);
	expect(calls).toBeLessThanOrEqual(firstCalls + 1);
	expect(measured).toBe(ceiling + 2);
	expect(changed).toEqual(renderView(cloned, { ...viewport, transcriptCache: undefined }));
});

test("fast assistant layout exposes chronological geometry and honors anchored scroll", () => {
	const rows = Array.from({ length: 40 }, (_, i) => ({ ...row(`g${i}`), content: `line ${i}` }));
	const state = { rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp" } as ViewState;
	let maxScroll = -1;
	let geometry: readonly { id: string; start: number; height: number }[] = [];
	const frame = renderView(state, {
		width: 40,
		height: 12,
		theme,
		onLayout: (layout) => {
			maxScroll = layout.maxScroll;
			geometry = layout.rows ?? [];
			return 10;
		},
	});
	expect(maxScroll).toBeGreaterThan(0);
	expect(geometry).toHaveLength(40);
	expect(geometry[0]).toEqual({ id: "g0", start: 0, height: 1 });
	expect(geometry[39]).toEqual({ id: "g39", start: 39, height: 1 });
	expect(frame.some((line) => line.includes("line 25"))).toBe(true);
	expect(frame.some((line) => line.includes("line 0"))).toBe(false);

	const wrapped = { ...row("wrapped"), content: "A sufficiently long **formatted** assistant line wraps at the active terminal width." };
	const wrappedState = { ...state, rows: [wrapped] };
	let wrappedHeight = 0;
	renderView(wrappedState, {
		width: 20,
		height: 12,
		theme,
		onLayout: (layout) => { wrappedHeight = layout.rows?.[0]?.height ?? -1; },
	});
	expect(wrappedHeight).toBe(renderTranscriptRow(wrapped, 20, theme).length);
});

test("long single-turn layout visits history linearly during input redraws", () => {
	let kindReads = 0;
	const rows: TranscriptRow[] = [{ ...row("question"), kind: "user" }];
	for (let i = 0; i < 800; i++) {
		rows.push(i % 2 === 0
			? { ...row(`tool-${i}`), kind: "tool", name: "Read", preview: `file-${i}.ts` }
			: { ...row(`reply-${i}`), get kind() { kindReads++; return "assistant" as const; } });
	}
	const cache = createTranscriptCache(renderTranscriptRow);
	const state = { rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp" } as ViewState;
	let measuredRows = 0;
	const viewport = { width: 80, height: 24, theme, transcriptCache: cache,
		onLayout: (layout: { rows?: readonly unknown[] }) => { measuredRows = layout.rows?.length ?? 0; } };
	renderView(state, viewport);
	kindReads = 0;
	renderView({ ...state, input: "typing", cursor: 6 }, viewport);
	expect(measuredRows).toBe(rows.length);
	// Count real row visits, not elapsed time: repeating a backward scan for
	// every reply becomes quadratic even when markdown is already cached.
	expect(kindReads).toBeLessThan(rows.length * 40);
});

test("a full cache admits newer settled rows instead of pinning old history", () => {
	const counts = new Map<string, number>();
	const cache = createTranscriptCache((r) => {
		counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
		return ["x".repeat(80)];
	}, 250);
	const old = row("old"), recent = row("recent");
	cache.beginFrame([old], 40, theme); cache.render(old); cache.endFrame();
	for (let i = 0; i < 2; i++) {
		cache.beginFrame([old, recent], 40, theme);
		cache.render(recent); cache.render(old); cache.endFrame();
	}
	expect(counts.get("recent")).toBe(1);
	expect(counts.get("old")).toBe(2);
});

test("viewport slicing reads only selected line values", () => {
	let reads = 0;
	const chunks = Array.from({ length: 100 }, () => new Proxy(Array(10).fill("line") as string[], {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		},
	}));
	expect(sliceTranscriptLines(chunks, 490, 510)).toHaveLength(20);
	expect(reads).toBe(20);
});

test("group membership and boundary closure invalidate unchanged revision sums", () => {
	const source: TranscriptRow[] = [{ ...row("tool1"), kind: "tool", name: "Read", preview: "a.ts", collapsed: false }];
	const cache = createTranscriptCache(renderTranscriptRow);
	const draw = () => {
		const group = buildActivityStream(source)[0]!;
		cache.beginFrame([group], 60, theme);
		const result = cache.render(group);
		expect(result).toEqual(renderTranscriptRow(group, 60, theme));
		cache.endFrame();
		return result;
	};
	const first = draw();
	source.push({ ...source[0]!, id: "tool2", preview: "b.ts" });
	expect(draw()).not.toEqual(first);
	source[1]!.content = "changed details";
	draw();
	source[1]!.status = "live";
	const running = draw();
	source.push({ ...row("reply"), content: "A real conversation boundary" });
	expect(draw()).not.toEqual(running);
});

test("cached layout matches fresh layout across width, height, scroll, theme, timestamps and folds", () => {
	const rows: TranscriptRow[] = Array.from({ length: 40 }, (_, i) => ({
		...row(`m${i}`), content: `Message ${i}: **long wrapped content** `.repeat(5), createdAt: 1000,
	}));
	rows.push({ ...row("plan"), kind: "tool", name: "Read", content: "first\nsecond\nthird", preview: "example.ts", collapsed: false });
	const cache = createTranscriptCache(renderTranscriptRow);
	const mutableTheme = structuredClone(theme);
	for (const width of [20, 40, 100]) for (const height of [8, 24]) for (const scroll of [0, 7, 1000]) {
		for (const stage of [0, 1]) {
			const state = { rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp", transcriptScroll: scroll, timestampStage: stage } as ViewState;
			const compare = () => {
				let cachedHeight = 0, freshHeight = 0;
				const actual = renderView(state, { width, height, theme: mutableTheme, transcriptCache: cache, onLayout: (i) => { cachedHeight = i.maxScroll; } });
				const expected = renderView(state, { width, height, theme: mutableTheme, onLayout: (i) => { freshHeight = i.maxScroll; } });
				expect(actual).toEqual(expected);
				expect(cachedHeight).toBe(freshHeight);
			};
			compare();
			rows[40]!.collapsed = !rows[40]!.collapsed;
			mutableTheme.markdown.heading = mutableTheme.markdown.heading === "red" ? "blue" : "red";
			mutableTheme.assistant = mutableTheme.assistant === "red" ? "blue" : "red";
			compare();
		}
	}
});

test("GEN-004 inline fast height equals authoritative renderer or falls back", () => {
	const cases = [
		"", "\n", "\n\n", " \n\n ", "alpha", "**a**", "__b__", "~~c~~",
		"`d`", "*e*", "_f_", "before **bold** and *italic* plus `code`",
		"a\n\nb", "a\n\n\n\nb", "\n\nalpha\n\n\nbeta\n\n",
		"**unfinished", "unfinished *", "unfinished `", "~~unfinished",
		"one_word", "# Title", "- bullet", "* list", "> quote", "1. list",
		"[link](url)", "http://example.com", "<b>tag</b>", "|table|",
		"漢字", "CJK中文", "emoji 🧠", "\x1b[31mred\x1b[0m",
		"tabs\tinside", "slash\\escape", "repeated    spaces",
		"A very long line of ordinary words ".repeat(20),
		"unbroken".repeat(80),
	];
	for (const width of [5, 12, 23, 40, 80]) {
		for (const content of cases) {
			const source = { ...row("measured"), content };
			const fast = measureSimpleAssistantRowHeight(source, width, theme, 0);
			if (fast !== undefined) {
				expect(fast).toBe(renderTranscriptRow(source, width, theme).length);
			}
		}
	}
	for (const content of ["__b__", "**unbalanced", "漢字", "\x1b[31m", "<span>", "long".repeat(50)]) {
		expect(measureSimpleAssistantRowHeight({ ...row(), content }, 12, theme, 0)).toBeUndefined();
	}
});

test("GEN-004 batch scalar buffers reuse unchanged layout and COW on in-place changes", () => {
	const cache = createTranscriptCache(renderTranscriptRow);
	const rows: TranscriptRow[] = Array.from({ length: 120 }, (_, i) => ({
		...row(`batch-${i}`), content: `line ${i}`,
	}));
	const get = () => {
		cache.beginFrame(rows, 40, theme);
		const value = cache.layoutSimpleRows(rows, 40, theme, 0, measureSimpleAssistantRowHeight);
		cache.endFrame();
		expect(value).toBeDefined();
		return value!;
	};
	const initial = get();
	expect(get()).toBe(initial);
	rows[1]!.content = "altered"; // Same height, still invalidate.
	const sameHeight = get();
	expect(sameHeight).not.toBe(initial);
	expect(sameHeight.heights[1]).toBe(initial.heights[1]);
	expect(get()).toBe(sameHeight);
	rows[3]!.content = "a\n\nb";
	const taller = get();
	expect(taller.heights[3]).toBe(3);
	expect(taller.starts[4]).toBe(initial.starts[4]! + 2);
	expect(initial.starts[4]).toBe(4);
	rows[0]!.id = "changed-id";
	const renamed = get();
	expect(renamed.ids[0]).toBe("changed-id");
	expect(initial.ids[0]).toBe("batch-0");
	rows[2]!.collapsed = false;
	expect(get()).not.toBe(renamed);
	rows[2]!.revision += 1;
	expect(get()).not.toBe(renamed);
	rows[2]!.status = "live";
	cache.beginFrame(rows, 40, theme);
	expect(cache.layoutSimpleRows(rows, 40, theme, 0, measureSimpleAssistantRowHeight)).toBeUndefined();
	cache.endFrame();
	rows[2]!.status = "complete";
	expect(get()).toBeDefined();
	rows[2]!.createdAt = 1000;
	cache.beginFrame(rows, 40, theme);
	expect(cache.layoutSimpleRows(rows, 40, theme, 0, measureSimpleAssistantRowHeight)).toBeUndefined();
	cache.endFrame();
});

test("GEN-004 cached and uncached frames, scroll ceilings and lazy geometry match", () => {
	const rows: TranscriptRow[] = Array.from({ length: 160 }, (_, i) => ({
		...row(`scroll-${i}`),
		content: i % 8 === 0 ? "first\n\nsecond" : i % 7 === 0 ? "**bold** `inline`" : `reply ${i}`,
	}));
	const state = { rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp" } as ViewState;
	const cache = createTranscriptCache(renderTranscriptRow);
	for (const width of [19, 36, 80]) for (const height of [9, 23]) {
		let ceiling = 0;
		renderView(state, { width, height, theme, transcriptCache: cache, onLayout: (layout) => { ceiling = layout.maxScroll; } });
		for (const scroll of [0, 1, 2, 3, 8, 11, Math.floor(ceiling / 2), ceiling - 1, ceiling, ceiling + 50]) {
			const scrolled = { ...state, transcriptScroll: scroll };
			let maxA = -1, maxB = -1;
			let rowsA: readonly { id: string; start: number; height: number }[] = [];
			let rowsB: readonly { id: string; start: number; height: number }[] = [];
			const cached = renderView(scrolled, { width, height, theme, transcriptCache: cache, onLayout: (layout) => {
				maxA = layout.maxScroll;
				rowsA = layout.rows ?? [];
			} });
			const fresh = renderView(scrolled, { width, height, theme, onLayout: (layout) => {
				maxB = layout.maxScroll;
				rowsB = layout.rows ?? [];
			} });
			expect(cached).toEqual(fresh);
			expect(maxA).toBe(maxB);
			expect(rowsA).toEqual(rowsB);
		}
	}
});

test("GEN-004 deferred geometry survives later height and ID mutations", () => {
	const rows = Array.from({ length: 50 }, (_, i) => ({ ...row(`prior-${i}`), content: `row ${i}` }));
	const state = { rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp" } as ViewState;
	const cache = createTranscriptCache(renderTranscriptRow);
	let getOld: (() => readonly { id: string; start: number; height: number }[]) | undefined;
	renderView(state, { width: 40, height: 12, theme, transcriptCache: cache, onLayout: (layout) => {
		getOld = () => layout.rows ?? [];
	} });
	rows[2]!.content = "a\n\nb";
	rows[3]!.id = "new-id";
	let newest: readonly { id: string; start: number; height: number }[] = [];
	renderView(state, { width: 40, height: 12, theme, transcriptCache: cache, onLayout: (layout) => {
		newest = layout.rows ?? [];
	} });
	expect(getOld?.()[2]).toEqual({ id: "prior-2", start: 2, height: 1 });
	expect(getOld?.()[3]).toEqual({ id: "prior-3", start: 3, height: 1 });
	expect(newest[2]).toEqual({ id: "prior-2", start: 2, height: 3 });
	expect(newest[3]).toEqual({ id: "new-id", start: 5, height: 1 });
});

test("GEN-004 in-place assistant mutations never return stale rendered frames", () => {
	const rows: TranscriptRow[] = Array.from({ length: 80 }, (_, i) => ({
		...row(`mutation-${i}`), content: `text ${i}`,
	}));
	const cache = createTranscriptCache(renderTranscriptRow);
	const state = { rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp" } as ViewState;
	const draw = () => {
		let maxA = 0, maxB = 0;
		const actual = renderView(state, { width: 38, height: 14, theme, transcriptCache: cache, onLayout: (layout) => {
			maxA = layout.maxScroll;
		} });
		const expected = renderView(state, { width: 38, height: 14, theme, onLayout: (layout) => {
			maxB = layout.maxScroll;
		} });
		expect(actual).toEqual(expected);
		expect(maxA).toBe(maxB);
	};
	draw();
	rows[75]!.content = "mutated\n\nnew body";
	draw();
	rows[75]!.revision++;
	draw();
	rows[75]!.collapsed = false;
	draw();
	rows[75]!.status = "live";
	draw();
	rows[75]!.status = "complete";
	draw();
	rows[75]!.createdAt = 1_000;
	draw();
	rows[75]!.createdAt = undefined;
	draw();
	rows[75]!.kind = "user";
	draw();
	rows[75]!.kind = "assistant";
	draw();
	rows[75]!.id = "renamed";
	draw();
});

test("GEN-004 flat projection never duplicates assistant arrays", () => {
	const rows = Array.from({ length: 8000 }, (_, i) => ({ ...row(`flat-${i}`), content: `plain ${i}` }));
	expect(buildActivityStream(rows)).toBe(rows);
	rows[3]!.content = "new in-place content";
	expect(buildActivityStream(rows)[3]!.content).toBe("new in-place content");
	const mixed: TranscriptRow[] = [...rows, { ...row("tool"), kind: "tool", name: "Read" }];
	expect(buildActivityStream(mixed)).not.toBe(mixed);
});

test("10WH mixed 350+70 transcript with createdAt, live rows, section spacers, and timestampStage matches uncached renderView", () => {
	const rows: TranscriptRow[] = [];
	for (let i = 0; i < 420; i++) {
		if (i % 6 === 0) {
			rows.push({
				id: `tool-${i}`,
				revision: 0,
				kind: "tool",
				name: i % 12 === 0 ? "Edit" : "Read",
				preview: `src/file-${i}.ts`,
				content: `line 1 of ${i}\nline 2 of ${i}`,
				...(i % 12 === 0 ? { diff: "-old\n+new" } : {}),
				status: "complete",
				createdAt: 1_700_000_000_000 + i * 60_000,
				collapsed: false,
			});
		} else if (i % 18 === 1) {
			rows.push({
				id: `user-${i}`,
				revision: 0,
				kind: "user",
				content: `user turn ${i}`,
				status: "complete",
				createdAt: 1_700_000_000_000 + i * 60_000,
			});
		} else {
			rows.push({
				id: `asst-${i}`,
				revision: 0,
				kind: "assistant",
				content: `Assistant prose ${i} with **inline** formatting`,
				status: "complete",
				createdAt: 1_700_000_000_000 + i * 60_000,
			});
		}
	}
	// Trailing assistant -> thinking triggers trailingSpacerCount, plus live row.
	rows.push({
		id: "tail-think",
		revision: 0,
		kind: "thinking",
		content: "thinking body",
		status: "live",
		createdAt: 1_700_000_000_000,
		collapsed: true,
	});

	let calls = 0;
	const cache = createTranscriptCache((...args) => { calls++; return renderTranscriptRow(...args); });
	const checkParity = (scroll: number, timestampStage: number, animationTimeMs: number, themeName: "graphite" | "ledger" | "studio" | "zen" = "graphite") => {
		const activeTheme = getTheme(themeName);
		const cloned = rows.map((r) => ({ ...r }));
		const state = {
			rows: cloned,
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: true,
			modelName: "m",
			cwd: "/tmp",
			transcriptScroll: scroll,
			timestampStage,
			animationTimeMs,
		} as ViewState;
		let maxA = -1;
		let maxB = -1;
		let geomA: readonly { id: string; start: number; height: number }[] = [];
		let geomB: readonly { id: string; start: number; height: number }[] = [];
		const actual = renderView(state, {
			width: 80,
			height: 24,
			theme: activeTheme,
			transcriptCache: cache,
			onLayout: (l) => { maxA = l.maxScroll; geomA = l.rows ?? []; },
		});
		const expected = renderView(state, {
			width: 80,
			height: 24,
			theme: activeTheme,
			onLayout: (l) => { maxB = l.maxScroll; geomB = l.rows ?? []; },
		});
		expect(actual).toEqual(expected);
		expect(maxA).toBe(maxB);
		expect(geomA).toEqual(geomB);
	};

	checkParity(0, 0, 500);
	const callsAfterCold = calls;
	// Warm frames with settled rows only: zero re-renders for settled rows!
	rows[rows.length - 1]!.status = "complete";
	checkParity(0, 0, 500);
	const callsAfterSettled = calls;
	// Only the newly-complete thinking row should render; none of the 420 settled rows.
	expect(callsAfterSettled - callsAfterCold).toBeLessThanOrEqual(2);
	checkParity(0, 0, 600);
	expect(calls).toBe(callsAfterSettled);

	// Timestamp stage toggle & minute mutation invalidation.
	checkParity(0, 1, 600);
	rows[419]!.createdAt = 1_700_000_000_000 + 999 * 60_000;
	checkParity(12, 1, 600);
	checkParity(5, 0, 600, "ledger");
	checkParity(0, 0, 600, "studio");
	checkParity(0, 0, 600, "zen");
});

test("10WH simple assistant createdAt invalidation works inside createTranscriptCache measure and render", () => {
	let renders = 0;
	const cache = createTranscriptCache((...args) => { renders++; return renderTranscriptRow(...args); });
	const msg: TranscriptRow = {
		id: "ts-row",
		revision: 0,
		kind: "assistant",
		content: "Timestamped reply",
		status: "complete",
		createdAt: 1_700_000_000_000,
	};
	cache.beginFrame([msg], 60, theme, 0);
	const first = cache.render({ ...msg });
	cache.endFrame();
	expect(renders).toBe(1);

	// Same createdAt -> cache hit
	cache.beginFrame([msg], 60, theme, 0);
	expect(cache.render({ ...msg })).toBe(first);
	cache.endFrame();
	expect(renders).toBe(1);

	// Minute changes -> must invalidate and re-render timestamp
	const later = { ...msg, createdAt: 1_700_000_120_000 };
	cache.beginFrame([later], 60, theme, 0);
	const second = cache.render(later);
	cache.endFrame();
	expect(renders).toBe(2);
	expect(second).not.toEqual(first);
	expect(second).toEqual(renderTranscriptRow(later, 60, theme, 0));
});
