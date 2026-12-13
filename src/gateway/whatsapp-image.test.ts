import { describe, expect, test } from "bun:test";
import {
	ALBUM_WINDOW_MS,
	resolveAlbumWindowMs,
} from "./whatsapp-image.ts";

describe("WhatsApp image album window", () => {
	test("keeps the production default", () => {
		expect(resolveAlbumWindowMs({ log: () => {} })).toBe(ALBUM_WINDOW_MS);
	});

	test("accepts a short test-controlled window", () => {
		expect(
			resolveAlbumWindowMs({
				log: () => {},
				albumWindowMs: 5,
			}),
		).toBe(5);
	});
});
