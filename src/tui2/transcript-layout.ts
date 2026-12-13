import { isDeepStrictEqual } from "node:util";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import type { Theme } from "./shared/theme.ts";

type RowRenderer = (row: TranscriptRow, width: number, theme: Theme, timestampStage: number, animationTimeMs: number) => string[];
type SimpleAssistantSnapshot = {
	id: string;
	content: string;
	revision: number;
	status: TranscriptRow["status"];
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
	return row.kind === "assistant" && row.createdAt === undefined;
}
function simpleAssistantSnapshot(row: TranscriptRow): SimpleAssistantSnapshot | undefined {
	return isSimpleAssistant(row) ? {
		id: row.id, content: row.content, revision: row.revision,
		status: row.status, collapsed: row.collapsed,
	} : undefined;
}
function sameSimpleAssistant(saved: SimpleAssistantSnapshot, row: TranscriptRow): boolean {
	return saved.id === row.id && saved.content === row.content &&
		saved.revision === row.revision && saved.status === row.status &&
		saved.collapsed === row.collapsed;
}

export type SimpleLayout = {
	readonly starts: Uint32Array;
	readonly heights: Uint32Array;
	/** Frozen scalar IDs: a deferred geometry getter never consults mutable rows. */
	readonly ids: readonly string[];
	readonly total: number;
};

/** One renderer owns one bounded cache. Complex projected rows use independent
 * cloned snapshots; plain assistant rows compare immutable scalar values. */
export function createTranscriptCache(renderRow: RowRenderer, maxCharacters = 6_000_000) {
	let entries = new Map<string, CachedRow>();
	let frameEntries: Map<string, CachedRow> | undefined;
	const heightEntries = new Map<string, { snapshot: SimpleAssistantSnapshot; height: number }>();
	let characters = 0;
	let context: { width: number; theme: Theme; timestampStage: number } | undefined;

	// Parallel arrays: no per-row object/callback and no mutations on warm frames.
	// Layout is immutable once published to onLayout's lazy rows getter.
	let cachedIds: string[] = [];
	let cachedContents: string[] = [];
	let cachedRevisions = new Int32Array(0);
	let cachedCollapsed = new Int8Array(0);
	let currentLayout: SimpleLayout | undefined;

	function resetLayout(): void {
		cachedIds = [];
		cachedContents = [];
		cachedRevisions = new Int32Array(0);
		cachedCollapsed = new Int8Array(0);
		currentLayout = undefined;
	}

	return {
		beginFrame(_rows: readonly TranscriptRow[], width: number, theme: Theme, timestampStage = 0) {
			if (frameEntries) entries = frameEntries;
			frameEntries = new Map();
			characters = 0;
			const next = { width, theme, timestampStage: timestampStage >= 1 ? 1 : 0 };
			if (!context || !isDeepStrictEqual(context, next)) {
				entries.clear();
				heightEntries.clear();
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
				heightEntries.set(row.id, { snapshot: simpleAssistantSnapshot(row)!, height });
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
				for (let i = 0; i < n; i++) {
					const row = rows[i]!;
					if (row.id !== ids[i] || row.content !== contents[i] ||
						row.revision !== revisions[i] ||
						(row.collapsed === undefined ? -1 : row.collapsed ? 1 : 0) !== folds[i] ||
						row.kind !== "assistant" || row.status !== "complete" ||
						row.createdAt !== undefined) {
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

			let total = 0;
			for (let i = 0; i < n; i++) {
				const row = rows[i]!;
				// A signed 32-bit revision cache must never hide a change in a
				// fractional/large revision. Such rows use the complete renderer.
				if (row.kind !== "assistant" || row.status !== "complete" ||
					row.createdAt !== undefined || !Number.isInteger(row.revision) ||
					row.revision < -2147483648 || row.revision > 2147483647) return undefined;

				const fold = row.collapsed === undefined ? -1 : row.collapsed ? 1 : 0;
				const unchanged = sameLength && (
					i < firstChanged ||
					(row.id === cachedIds[i] && row.content === cachedContents[i] &&
						row.revision === cachedRevisions[i] && fold === cachedCollapsed[i])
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
			}
			// Commit only a complete layout; unsupported rows leave the regular
			// renderer authoritative. Retired arrays stay alive in old callbacks.
			const next = { starts, heights, ids, total };
			cachedIds = ids;
			cachedContents = contents;
			cachedRevisions = revisions;
			cachedCollapsed = collapsed;
			currentLayout = next;
			return next;
		},
		render(row: TranscriptRow, animationTimeMs = 0): string[] {
			if (!context || !frameEntries) throw new Error("beginFrame must precede transcript rendering");
			const current = frameEntries.get(row.id);
			const cached = current ?? entries.get(row.id);
			const simple = row.status !== "live" && isSimpleAssistant(row);
			const reusable = row.status !== "live" && cached !== undefined && (
				cached.simpleAssistant
					? simple && sameSimpleAssistant(cached.simpleAssistant, row)
					: isDeepStrictEqual(cached.row, row)
			);
			if (current) { characters -= current.characters; frameEntries.delete(row.id); }
			const lines = reusable ? cached.lines : renderRow(row, context.width, context.theme, context.timestampStage, animationTimeMs);
			if (row.status !== "live" && frameEntries.size < 10_000 && characters < maxCharacters) {
				const lineCharacters = reusable ? 0 : lines.reduce((sum, line) => sum + line.length, 0);
				const size = reusable
					? cached.characters
					: simple
						? row.id.length + row.content.length + lineCharacters + 64
						: JSON.stringify(row).length + lineCharacters;
				if (characters + size <= maxCharacters) {
					frameEntries.set(row.id, reusable
						? cached
						: {
							row: simple ? row : structuredClone(row),
							lines, characters: size,
							...(simple ? { simpleAssistant: simpleAssistantSnapshot(row)! } : {}),
						});
					characters += size;
				}
			}
			return lines;
		},
		endFrame() {
			if (frameEntries) entries = frameEntries;
			frameEntries = undefined;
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
