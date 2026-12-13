import { describe, expect, test } from "bun:test";
import {
	buildVideoInput,
	realVideoModel,
	VIDEO_ASPECTS_BY_MODEL,
	VIDEO_MODEL_LABELS,
} from "./studio.ts";
import { canUseVideoModel } from "../license/entitlements.ts";
import { costUsdPerSec } from "./pricing.ts";

describe("video studio — seedance-2.5", () => {
	test("maps to the kie.ai bytedance/seedance-2-5 model id", () => {
		expect(realVideoModel("seedance-2.5")).toBe("bytedance/seedance-2-5");
		expect(realVideoModel("seedance")).toBe("bytedance/seedance-2");
		expect(realVideoModel("kling-pro")).toBe("kling-3.0/video");
	});

	test("has a user-facing label and the full 6-aspect set", () => {
		expect(VIDEO_MODEL_LABELS["seedance-2.5"]).toBe("Seedance 2.5");
		expect(VIDEO_ASPECTS_BY_MODEL["seedance-2.5"]).toEqual([
			"1:1", "4:3", "3:4", "16:9", "9:16", "21:9",
		]);
	});

	test("is paid only (Coding with image packs, legacy Pro/Team), never free", () => {
		expect(canUseVideoModel("pro", "seedance-2.5")).toBe(true);
		expect(canUseVideoModel("team", "seedance-2.5")).toBe(true);
		expect(canUseVideoModel("free", "seedance-2.5")).toBe(false);
		expect(canUseVideoModel("coding", "seedance-2.5")).toBe(true);
	});

	test("builds the same seedance-style t2v input", () => {
		const input = buildVideoInput({
			model: "seedance-2.5",
			mode: "t2v",
			prompt: "a cat",
			duration: 10,
			aspect: "16:9",
			resolution: "1080p",
		});
		expect(input).toEqual({
			prompt: "a cat",
			aspect_ratio: "16:9",
			duration: 10,
			resolution: "1080p",
			generate_audio: false,
			nsfw_checker: true,
		});
	});

	test("builds i2v input with first_frame_url", () => {
		const input = buildVideoInput({
			model: "seedance-2.5",
			mode: "i2v",
			prompt: "a cat",
			imageUrl: "https://x/img.png",
			duration: 10,
			aspect: "16:9",
			resolution: "1080p",
		});
		expect(input.first_frame_url).toBe("https://x/img.png");
	});

	test("has a cost rate above the seedance-2 class (30s/4K flagship)", () => {
		const s25 = costUsdPerSec("seedance-2.5", process.env, "720p");
		const s2 = costUsdPerSec("seedance", process.env, "720p");
		expect(s25).toBeGreaterThan(s2);
		expect(s25).toBeGreaterThan(0);
	});
});
