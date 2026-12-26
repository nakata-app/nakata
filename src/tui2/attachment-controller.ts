// Composer attachment lifecycle (dropped images/videos + bounded sips thumbnail
// cache) and initial transcript seeding extracted from src/tui2/entry.ts.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AttachedImage,
	extractDroppedImages,
	type VideoRef,
} from "../cli/at-mention.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { syncAttachmentsToPrompt } from "./shared/attachments.ts";
import type { DisplayMessage } from "./shared/types.ts";

const MAX_THUMBNAIL_CACHE_ENTRIES = 64;

export interface AttachmentControllerDeps {
	getCwd: () => string;
	getInput: () => { text: string; cursor: number };
	getAttachedImages: () => AttachedImage[];
	setAttachedImages: (images: AttachedImage[]) => void;
	getAttachedVideos: () => VideoRef[];
	setAttachedVideos: (videos: VideoRef[]) => void;
	clearPasteChips: () => void;
	turnState: Pick<TurnState, "apply">;
	/** Optional injectable thumbnail generator for tests. */
	generateThumbnail?: (path: string) => string | undefined;
}

export function createAttachmentController(deps: AttachmentControllerDeps) {
	// Small base64 thumbnail for a dropped image, used for the kitty/iTerm2
	// inline preview above the attachment card. Produced once per path with
	// sips (macOS) and bounded-cached; falls back to undefined on any failure
	// so the card renders text-only.
	const thumbnailCache = new Map<string, string>();
	let thumbSeq = 0;

	const defaultGenerateThumbnail = (path: string): string | undefined => {
		const tmp = join(tmpdir(), `svelka-thumb-${process.pid}-${thumbSeq++}.png`);
		try {
			const res = spawnSync(
				"sips",
				["-Z", "160", "-s", "format", "png", path, "--out", tmp],
				{ stdio: "ignore" },
			);
			if (res.status !== 0 || !existsSync(tmp)) return undefined;
			return readFileSync(tmp).toString("base64");
		} catch {
			return undefined;
		} finally {
			try {
				rmSync(tmp, { force: true });
			} catch {
				/* best-effort tmp cleanup */
			}
		}
	};

	const generateThumbnail = deps.generateThumbnail ?? defaultGenerateThumbnail;

	const thumbnailFor = (path: string): string | undefined => {
		const cached = thumbnailCache.get(path);
		if (cached !== undefined) return cached;
		const b64 = generateThumbnail(path);
		if (b64 === undefined) return undefined;
		if (thumbnailCache.size >= MAX_THUMBNAIL_CACHE_ENTRIES) {
			const oldest = thumbnailCache.keys().next().value;
			if (oldest !== undefined) thumbnailCache.delete(oldest);
		}
		thumbnailCache.set(path, b64);
		return b64;
	};

	const attachmentMetadata = () => [
		...deps.getAttachedImages().map(({ data: _data, ...image }) => ({
			kind: "image" as const,
			...image,
			thumbnailBase64: image.path ? thumbnailFor(image.path) : undefined,
		})),
		...deps.getAttachedVideos().map((video) => ({ kind: "video" as const, ...video })),
	];

	const reconcileAttachments = (): void => {
		const images = deps.getAttachedImages();
		const videos = deps.getAttachedVideos();
		if (images.length === 0 && videos.length === 0) return;
		const input = deps.getInput();
		const synced = syncAttachmentsToPrompt(input.text, images, videos);
		input.text = synced.value;
		input.cursor = Math.min(input.cursor, input.text.length);
		deps.setAttachedImages(synced.images);
		deps.setAttachedVideos(synced.videos);
	};

	const attachDroppedPaths = (raw: string): string => {
		if (!/\.(?:png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv|avi|m4v)(?:['"])?(?:\s|$)/i.test(raw)) {
			return raw;
		}
		const currentImages = deps.getAttachedImages();
		const currentVideos = deps.getAttachedVideos();
		const imageStart = currentImages.length + 1;
		const videoOffset = currentVideos.length;
		const dropped = extractDroppedImages(raw, deps.getCwd(), imageStart);
		for (const error of dropped.errors) {
			deps.turnState.apply({
				type: "system",
				content: `Error attaching dropped ${error}`,
				isError: true,
			});
		}
		if (dropped.images.length === 0 && dropped.videos.length === 0) return raw;
		deps.setAttachedImages([...currentImages, ...dropped.images]);
		deps.setAttachedVideos([...currentVideos, ...dropped.videos]);
		return dropped.text.replace(
			/\[Video #(\d+)\]/g,
			(_full, rawIndex: string) => `[Video #${videoOffset + Number(rawIndex)}]`,
		);
	};

	const attachComposerPaths = (): void => {
		const input = deps.getInput();
		const current = input.text;
		const atEnd = input.cursor === current.length;
		const next = attachDroppedPaths(current);
		if (next === current) return;
		input.text = next;
		input.cursor = atEnd ? next.length : Math.min(input.cursor, next.length);
		deps.clearPasteChips();
	};

	return {
		thumbnailFor,
		attachmentMetadata,
		reconcileAttachments,
		attachDroppedPaths,
		attachComposerPaths,
	};
}

/**
 * Seed the transcript with resumed initial messages or the welcome banner so
 * the screen is never empty at boot.
 */
export function seedInitialTranscript(
	turnState: Pick<TurnState, "apply">,
	initialMessages: readonly DisplayMessage[],
	welcomeBanner: string,
): void {
	if (initialMessages.length > 0) {
		for (const m of initialMessages) {
			const createdAt = "createdAt" in m ? m.createdAt : undefined;
			if (m.kind === "user") {
				turnState.apply({
					type: "user",
					content: m.text,
					createdAt,
					attachments: [
						...(m.images ?? []).map((image) => ({
							kind: "image" as const,
							...image,
						})),
						...(m.videos ?? []).map((video) => ({
							kind: "video" as const,
							...video,
						})),
					],
				});
			} else if (m.kind === "assistant") {
				turnState.apply({ type: "text", content: m.text, createdAt });
				turnState.apply({ type: "finish" });
			} else if (m.kind === "activity") {
				turnState.apply({
					type: "activity",
					message: m.text,
					phase: m.phase,
					importance: m.importance,
					createdAt,
				});
			} else if (m.kind === "system") {
				turnState.apply({ type: "system", content: m.text, isError: false, createdAt });
			}
		}
		return;
	}
	turnState.apply({
		type: "system",
		content: welcomeBanner,
		isError: false,
	});
}
