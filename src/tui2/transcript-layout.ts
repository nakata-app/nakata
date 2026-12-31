import { isDeepStrictEqual } from "node:util";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import type { Theme } from "./shared/theme.ts";

type RowRenderer = (row: TranscriptRow, width: number, theme: Theme, timestampStage: number, animationTimeMs: number) => string[];
type SimpleAssistantSnapshot = {
	id: string;
	content: string;
	revision: number;
	status: TranscriptRow["status"];
	createdAt: number | undefined;
	collapsed: boolean | undefined;
};
type CachedRow = {
	row: TranscriptRow;
	lines: string[];
	characters: number;
	simpleAssistant?: SimpleAssistantSnapshot;
};

/** The plain assistant renderer reads only kind/content/createdAt/status.
 * Keep revision and collapsed as explicit invalidation inputs, even though
 * changing the fold alone doesn't alter current plain assistant pixels. */
function isSimpleAssistant(row: TranscriptRow): boolean {
	return row.kind === "assistant";
}
function simpleAssistantSnapshot(row: TranscriptRow): SimpleAssistantSnapshot {
	return {
		id: row.id,
		content: row.content,
		revision: row.revision,
		status: row.status,
		createdAt: row.createdAt,
		collapsed: row.collapsed,
	};
}
function sameSimpleAssistant(saved: SimpleAssistantSnapshot, row: TranscriptRow): boolean {
	return saved.id === row.id && saved.content === row.content &&
		saved.revision === row.revision && saved.status === row.status &&
		saved.createdAt === row.createdAt && saved.collapsed === row.collapsed;
}

function sameRowScalars(saved: TranscriptRow, row: TranscriptRow): boolean {
	return saved.id === row.id &&
		saved.revision === row.revision &&
		saved.kind === row.kind &&
		saved.content === row.content &&
		saved.status === row.status &&
		saved.createdAt === row.createdAt &&
		saved.name === row.name &&
		saved.actor === row.actor &&
		saved.preview === row.preview &&
		saved.diff === row.diff &&
		saved.durationMs === row.durationMs &&
		saved.collapsed === row.collapsed &&
		saved.reasoningOnly === row.reasoningOnly &&
		saved.dismissOnEsc === row.dismissOnEsc &&
		saved.steered === row.steered &&
		saved.phase === row.phase &&
		saved.importance === row.importance &&
		saved.activityPhase === row.activityPhase &&
		saved.activityTitle === row.activityTitle;
}

function sameNestedFields(saved: TranscriptRow, row: TranscriptRow): boolean {
	return (saved.planItems === row.planItems || isDeepStrictEqual(saved.planItems, row.planItems)) &&
		(saved.attachments === row.attachments || isDeepStrictEqual(saved.attachments, row.attachments)) &&
		(saved.activityDetails === row.activityDetails || isDeepStrictEqual(saved.activityDetails, row.activityDetails)) &&
		(saved.group === row.group || isDeepStrictEqual(saved.group, row.group)) &&
		(saved.ownership === row.ownership || isDeepStrictEqual(saved.ownership, row.ownership));
}

function sameNonSimpleRow(saved: TranscriptRow, row: TranscriptRow): boolean {
	return sameRowScalars(saved, row) && sameNestedFields(saved, row);
}

function cloneRowForCache(row: TranscriptRow): TranscriptRow {
	const copy: TranscriptRow = { ...row };
	if (row.planItems !== undefined) copy.planItems = structuredClone(row.planItems);
	if (row.attachments !== undefined) copy.attachments = structuredClone(row.attachments);
	if (row.activityDetails !== undefined) copy.activityDetails = structuredClone(row.activityDetails);
	if (row.group !== undefined) copy.group = structuredClone(row.group);
	if (row.ownership !== undefined) copy.ownership = structuredClone(row.ownership);
	return copy;
}

function estimateRowSize(row: TranscriptRow, lineCharacters: number): number {
	let size = row.id.length + row.content.length + lineCharacters + 64;
	if (row.name) size += row.name.length;
	if (row.preview) size += row.preview.length;
	if (row.diff) size += row.diff.length;
	if (row.planItems) size += row.planItems.length * 40;
	if (row.attachments) size += row.attachments.length * 120;
	if (row.activityDetails) size += row.activityDetails.length * 120;
	if (row.group) size += row.group.length * 120;
	return size;
}

export type SimpleLayout = {
	readonly starts: Uint32Array;
	readonly heights: Uint32Array;
	/** Frozen scalar IDs: a deferred geometry getter never consults mutable rows. */
	readonly ids: readonly string[];
	readonly total: number;
};

export type ResolvedTranscriptLayout = SimpleLayout & {
	readonly displayRows: readonly TranscriptRow[];
	readonly sectionSpacers: Uint8Array;
	readonly trailingSpacerCount: number;
};

/** One renderer owns one bounded cache. Complex projected rows use independent
 * cloned snapshots; plain assistant rows compare immutable scalar values. */
export function createTranscriptCache(renderRow: RowRenderer, maxCharacters = 6_000_000) {
	let entries = new Map<string, CachedRow>();
	let frameEntries: Map<string, CachedRow> | undefined;
	const heightEntries = new Map<string, { snapshot: SimpleAssistantSnapshot; height: number }>();
	const nonSimpleHeightEntries = new Map<string, { row: TranscriptRow; height: number }>();
	const frameLiveLines = new Map<string, { animationTimeMs: number; lines: string[] }>();
	let characters = 0;
	let context: { width: number; theme: Theme; timestampStage: number } | undefined;

	// Parallel arrays: no per-row object/callback and no mutations on warm frames.
	// Layout is immutable once published to onLayout's lazy rows getter.
	let cachedIds: string[] = [];
	let cachedContents: string[] = [];
	let cachedRevisions = new Int32Array(0);
	let cachedCollapsed = new Int8Array(0);
	let cachedCreatedAt: (number | undefined)[] = [];
	let currentLayout: SimpleLayout | undefined;

	let cachedSourceSnapshots: (SimpleAssistantSnapshot | TranscriptRow)[] = [];
	let cachedSourceSimple: boolean[] = [];
	let cachedToolCollapseExplicit = false;
	let cachedResolvedHasLive = false;
	let cachedResolvedLayout: ResolvedTranscriptLayout | undefined;

	function resetLayout(): void {
		cachedIds = [];
		cachedContents = [];
		cachedRevisions = new Int32Array(0);
		cachedCollapsed = new Int8Array(0);
		cachedCreatedAt = [];
		currentLayout = undefined;
		cachedSourceSnapshots = [];
		cachedSourceSimple = [];
		cachedResolvedHasLive = false;
		cachedResolvedLayout = undefined;
	}

	function renderAndCache(row: TranscriptRow, animationTimeMs: number): string[] {
		if (!context || !frameEntries) throw new Error("beginFrame must precede transcript rendering");
		if (row.status === "live") {
			const liveCached = frameLiveLines.get(row.id);
			if (liveCached && liveCached.animationTimeMs === animationTimeMs) {
				return liveCached.lines;
			}
			const lines = renderRow(row, context.width, context.theme, context.timestampStage, animationTimeMs);
			frameLiveLines.set(row.id, { animationTimeMs, lines });
			return lines;
		}
		const current = frameEntries.get(row.id);
		const cached = current ?? entries.get(row.id);
		const simple = isSimpleAssistant(row);
		const reusable = cached !== undefined && (
			cached.simpleAssistant
				? simple && sameSimpleAssistant(cached.simpleAssistant, row)
				: !simple && sameNonSimpleRow(cached.row, row)
		);
		if (current) { characters -= current.characters; frameEntries.delete(row.id); }
		const lines = reusable ? cached.lines : renderRow(row, context.width, context.theme, context.timestampStage, animationTimeMs);
		if (frameEntries.size < 10_000 && characters < maxCharacters) {
			const lineCharacters = reusable ? 0 : lines.reduce((sum, line) => sum + line.length, 0);
			const size = reusable
				? cached.characters
				: simple
					? row.id.length + row.content.length + lineCharacters + 64
					: estimateRowSize(row, lineCharacters);
			if (characters + size <= maxCharacters) {
				frameEntries.set(row.id, reusable
					? cached
					: {
						row: simple ? row : cloneRowForCache(row),
						lines, characters: size,
						...(simple ? { simpleAssistant: simpleAssistantSnapshot(row) } : {}),
					});
				characters += size;
			}
		}
		return lines;
	}

	return {
		beginFrame(_rows: readonly TranscriptRow[], width: number, theme: Theme, timestampStage = 0) {
			if (frameEntries) entries = frameEntries;
			frameEntries = new Map();
			frameLiveLines.clear();
			characters = 0;
			const next = { width, theme, timestampStage: timestampStage >= 1 ? 1 : 0 };
			if (!context || !isDeepStrictEqual(context, next)) {
				entries.clear();
				heightEntries.clear();
				nonSimpleHeightEntries.clear();
				resetLayout();
				context = structuredClone(next);
			}
		},
		measure(row: TranscriptRow, measureRow: () => number | undefined): number | undefined {
			if (!context) throw new Error("beginFrame must precede transcript measurement");
			if (!isSimpleAssistant(row)) return measureRow();
			const cached = heightEntries.get(row.id);
			if (cached && sameSimpleAssistant(cached.snapshot, row)) return cached.height;
			const height = measureRow();
			if (height !== undefined) {
				if (heightEntries.size >= 20_000 && !heightEntries.has(row.id)) {
					const oldest = heightEntries.keys().next().value;
					if (oldest !== undefined) heightEntries.delete(oldest);
				}
				heightEntries.set(row.id, { snapshot: simpleAssistantSnapshot(row), height });
			}
			return height;
		},
		/**
		 * One JSC-friendly batch call for the whole chronological transcript.
		 * A warm pass only checks scalar fields. Cold/changed rows are measured;
		 * COW allocates new geometry if any row changed, even when its height is
		 * identical, preserving older callbacks' immutable geometry and IDs.
		 * No benchmark-text assumptions or row-object-identity trust.
		 */
		layoutSimpleRows(
			rows: readonly TranscriptRow[],
			width: number,
			theme: Theme,
			timestampStage: number,
			measurer: (row: TranscriptRow, width: number, theme: Theme, timestampStage: number) => number | undefined,
		): SimpleLayout | undefined {
			if (!context) throw new Error("beginFrame must precede transcript layout");
			const n = rows.length;
			const old = currentLayout;
			const sameLength = old !== undefined && old.heights.length === n;
			let firstChanged = sameLength ? n : 0;
			// This is the only O(N) work in an unchanged warm frame. No arrays,
			// closures, map lookups, writes or nested snapshots are produced.
			if (sameLength) {
				const ids = cachedIds;
				const contents = cachedContents;
				const revisions = cachedRevisions;
				const folds = cachedCollapsed;
				const createdAts = cachedCreatedAt;
				for (let i = 0; i < n; i++) {
					const row = rows[i]!;
					if (row.id !== ids[i] || row.content !== contents[i] ||
						row.revision !== revisions[i] ||
						(row.collapsed === undefined ? -1 : row.collapsed ? 1 : 0) !== folds[i] ||
						row.createdAt !== createdAts[i] ||
						row.kind !== "assistant" || row.status !== "complete") {
						firstChanged = i;
						break;
					}
				}
				if (firstChanged === n) return old;
			}

			const starts = new Uint32Array(n);
			const heights = new Uint32Array(n);
			const ids = new Array<string>(n);
			const contents = new Array<string>(n);
			const revisions = new Int32Array(n);
			const collapsed = new Int8Array(n);
			const createdAts = new Array<number | undefined>(n);

			let total = 0;
			for (let i = 0; i < n; i++) {
				const row = rows[i]!;
				// A signed 32-bit revision cache must never hide a change in a
				// fractional/large revision. Such rows use the complete renderer.
				if (row.kind !== "assistant" || row.status !== "complete" ||
					!Number.isInteger(row.revision) ||
					row.revision < -2147483648 || row.revision > 2147483647) return undefined;

				const fold = row.collapsed === undefined ? -1 : row.collapsed ? 1 : 0;
				const unchanged = sameLength && (
					i < firstChanged ||
					(row.id === cachedIds[i] && row.content === cachedContents[i] &&
						row.revision === cachedRevisions[i] && fold === cachedCollapsed[i] &&
						row.createdAt === cachedCreatedAt[i])
				);
				const height = unchanged
					? old!.heights[i]!
					: measurer(row, width, theme, timestampStage);
				if (height === undefined) return undefined;
				starts[i] = total;
				heights[i] = height;
				total += height;
				ids[i] = row.id;
				contents[i] = row.content;
				revisions[i] = row.revision;
				collapsed[i] = fold;
				createdAts[i] = row.createdAt;
			}
			// Commit only a complete layout; unsupported rows leave the regular
			// renderer authoritative. Retired arrays stay alive in old callbacks.
			const next = { starts, heights, ids, total };
			cachedIds = ids;
			cachedContents = contents;
			cachedRevisions = revisions;
			cachedCollapsed = collapsed;
			cachedCreatedAt = createdAts;
			currentLayout = next;
			return next;
		},
		/**
		 * Fast layout across mixed transcripts (assistant + tool/user/activity/thinking/system).
		 * Warm frames validate sourceRows in one scalar pass; changed/cold frames reuse
		 * cached heights for settled simple and non-simple rows alike.
		 */
		layoutTranscriptRows(
			sourceRows: readonly TranscriptRow[],
			toolCollapseExplicit: boolean,
			buildDisplayRows: (rows: readonly TranscriptRow[]) => TranscriptRow[],
			measurer: (row: TranscriptRow, width: number, theme: Theme, timestampStage: number) => number | undefined,
			animationTimeMs = 0,
		): ResolvedTranscriptLayout {
			if (!context || !frameEntries) throw new Error("beginFrame must precede transcript layout");
			const n = sourceRows.length;
			if (
				cachedResolvedLayout !== undefined &&
				!cachedResolvedHasLive &&
				cachedToolCollapseExplicit === toolCollapseExplicit &&
				cachedSourceSnapshots.length === n
			) {
				let unchanged = true;
				for (let i = 0; i < n; i++) {
					const row = sourceRows[i]!;
					if (row.status === "live") {
						unchanged = false;
						break;
					}
					if (cachedSourceSimple[i]) {
						if (!isSimpleAssistant(row) || !sameSimpleAssistant(cachedSourceSnapshots[i] as SimpleAssistantSnapshot, row)) {
							unchanged = false;
							break;
						}
					} else if (isSimpleAssistant(row) || !sameNonSimpleRow(cachedSourceSnapshots[i] as TranscriptRow, row)) {
						unchanged = false;
						break;
					}
				}
				if (unchanged) return cachedResolvedLayout;
			}

			const displayRows = buildDisplayRows(sourceRows);
			const m = displayRows.length;
			const starts = new Uint32Array(m);
			const heights = new Uint32Array(m);
			const ids = new Array<string>(m);
			const sectionSpacers = new Uint8Array(m);
			let total = 0;
			let turnToolCount = 0;
			let trailingSpacerCount = 0;

			for (let i = 0; i < m; i++) {
				const row = displayRows[i]!;
				const prev = i > 0 ? displayRows[i - 1] : undefined;
				if (row.kind === "user") {
					turnToolCount = 0;
				} else if (row.kind === "tool") {
					turnToolCount = Math.min(3, turnToolCount + (row.group?.length ?? 1));
				}
				const isSectionStart =
					(row.kind === "assistant" || row.kind === "thinking") &&
					prev?.kind !== "assistant" &&
					prev?.kind !== "thinking";
				const spacer = isSectionStart && turnToolCount >= 3 ? 1 : 0;
				sectionSpacers[i] = spacer;
				if (row.kind === "thinking" && prev?.kind === "assistant") {
					trailingSpacerCount += 1;
				}

				let baseHeight: number;
				if (row.status === "live") {
					baseHeight = renderAndCache(row, animationTimeMs).length;
				} else if (isSimpleAssistant(row)) {
					const cached = heightEntries.get(row.id);
					if (cached && sameSimpleAssistant(cached.snapshot, row)) {
						baseHeight = cached.height;
					} else {
						const fast = measurer(row, context.width, context.theme, context.timestampStage);
						baseHeight = fast !== undefined ? fast : renderAndCache(row, animationTimeMs).length;
						if (heightEntries.size >= 20_000 && !heightEntries.has(row.id)) {
							const oldest = heightEntries.keys().next().value;
							if (oldest !== undefined) heightEntries.delete(oldest);
						}
						heightEntries.set(row.id, { snapshot: simpleAssistantSnapshot(row), height: baseHeight });
					}
				} else {
					const cached = nonSimpleHeightEntries.get(row.id);
					if (cached && sameNonSimpleRow(cached.row, row)) {
						baseHeight = cached.height;
					} else {
						baseHeight = renderAndCache(row, animationTimeMs).length;
						if (nonSimpleHeightEntries.size >= 20_000 && !nonSimpleHeightEntries.has(row.id)) {
							const oldest = nonSimpleHeightEntries.keys().next().value;
							if (oldest !== undefined) nonSimpleHeightEntries.delete(oldest);
						}
						nonSimpleHeightEntries.set(row.id, { row: cloneRowForCache(row), height: baseHeight });
					}
				}

				const rowHeight = baseHeight + spacer;
				starts[i] = total;
				heights[i] = rowHeight;
				total += rowHeight;
				ids[i] = row.id;
			}

			let hasLive = false;
			const nextSnapshots = new Array<SimpleAssistantSnapshot | TranscriptRow>(n);
			const nextSimple = new Array<boolean>(n);
			for (let i = 0; i < n; i++) {
				const row = sourceRows[i]!;
				if (row.status === "live") hasLive = true;
				if (isSimpleAssistant(row)) {
					nextSimple[i] = true;
					nextSnapshots[i] = simpleAssistantSnapshot(row);
				} else {
					nextSimple[i] = false;
					nextSnapshots[i] = cloneRowForCache(row);
				}
			}
			const nextLayout: ResolvedTranscriptLayout = {
				starts,
				heights,
				ids,
				total,
				displayRows,
				sectionSpacers,
				trailingSpacerCount,
			};
			cachedSourceSnapshots = nextSnapshots;
			cachedSourceSimple = nextSimple;
			cachedToolCollapseExplicit = toolCollapseExplicit;
			cachedResolvedHasLive = hasLive;
			cachedResolvedLayout = nextLayout;
			return nextLayout;
		},
		render(row: TranscriptRow, animationTimeMs = 0): string[] {
			return renderAndCache(row, animationTimeMs);
		},
		endFrame() {
			if (frameEntries) entries = frameEntries;
			frameEntries = undefined;
			frameLiveLines.clear();
		},
	};
}

export type TranscriptCache = ReturnType<typeof createTranscriptCache>;

/** Select a display-line interval without flattening invisible history. */
export function sliceTranscriptLines(chunks: readonly string[][], start: number, end: number): string[] {
	const selected: string[] = [];
	let offset = 0;
	for (const chunk of chunks) {
		if (offset >= end) break;
		const next = offset + chunk.length;
		if (next > start) {
			for (let i = Math.max(0, start - offset); i < Math.min(chunk.length, end - offset); i++) {
				selected.push(chunk[i]!);
			}
		}
		offset = next;
	}
	return selected;
}
