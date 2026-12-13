import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { hfTokenFilePath, resolveHfToken } from "./hf-auth.ts";

describe("Hugging Face token resolution", () => {
	test("HF_TOKEN wins over deprecated aliases and token files", () => {
		let reads = 0;
		const resolved = resolveHfToken(
			{
				HF_TOKEN: "  hf_primary  ",
				HUGGING_FACE_HUB_TOKEN: "hf_legacy",
			},
			{
				home: "/tmp/hf-home",
				readFile: () => {
					reads += 1;
					return "hf_file";
				},
			},
		);
		expect(resolved).toEqual({ token: "hf_primary", source: "HF_TOKEN" });
		expect(reads).toBe(0);
	});

	test("supports the compatibility environment token names", () => {
		expect(resolveHfToken({ HUGGINGFACE_HUB_TOKEN: "hf_a" })).toMatchObject({
			token: "hf_a",
			source: "HUGGINGFACE_HUB_TOKEN",
		});
		expect(resolveHfToken({ HUGGING_FACE_HUB_TOKEN: "hf_b" })).toMatchObject({
			token: "hf_b",
			source: "HUGGING_FACE_HUB_TOKEN",
		});
		expect(resolveHfToken({ HUGGINGFACE_TOKEN: "hf_c" })).toMatchObject({
			token: "hf_c",
			source: "HUGGINGFACE_TOKEN",
		});
	});

	test("matches Hugging Face HF_TOKEN_PATH, HF_HOME, and XDG precedence", () => {
		const home = "/Users/tester";
		expect(hfTokenFilePath({ HF_TOKEN_PATH: "~/custom-token" }, home)).toBe(
			join(home, "custom-token"),
		);
		expect(hfTokenFilePath({ HF_HOME: "/secure/hf" }, home)).toBe(
			"/secure/hf/token",
		);
		expect(hfTokenFilePath({ XDG_CACHE_HOME: "/cache" }, home)).toBe(
			"/cache/huggingface/token",
		);
		expect(hfTokenFilePath({}, home)).toBe(
			join(home, ".cache", "huggingface", "token"),
		);
	});

	test("reads and trims the CLI token cache without exposing it", () => {
		const home = "/Users/tester";
		const path = join(home, ".cache", "huggingface", "token");
		const resolved = resolveHfToken(
			{},
			{
				home,
				readFile: (file) => {
					expect(file).toBe(path);
					return "  hf_cached\n";
				},
			},
		);
		expect(resolved).toEqual({ token: "hf_cached", source: "token-file", path });
	});

	test("missing token cache resolves as logged out", () => {
		const resolved = resolveHfToken(
			{},
			{
				home: "/Users/tester",
				readFile: () => {
					throw new Error("ENOENT");
				},
			},
		);
		expect(resolved).toEqual({});
	});
});
