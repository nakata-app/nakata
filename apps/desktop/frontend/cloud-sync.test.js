import { describe, expect, test } from "bun:test";
import {
	artifactMime,
	artifactPathId,
	artifactPathsFromTranscript,
	base64ToBytes,
	buildContinuationMessages,
	buildContinuationPrompt,
	bytesToBase64,
	haveArtifactsChanged,
	mergeArtifactLists,
} from "./cloud-sync.js";

describe("cloud-sync helpers", () => {
	test("bytesToBase64 and base64ToBytes round-trip binary payloads", () => {
		const sample = new Uint8Array([0, 1, 127, 128, 255, 42, 99]);
		const encoded = bytesToBase64(sample);
		const decoded = base64ToBytes(encoded);
		expect(Array.from(decoded)).toEqual(Array.from(sample));
	});

	test("artifactMime resolves common extensions and falls back", () => {
		expect(artifactMime("chart.PNG")).toBe("image/png");
		expect(artifactMime("report.pdf")).toBe("application/pdf");
		expect(artifactMime("clip.mp4")).toBe("video/mp4");
		expect(artifactMime("unknown.bin")).toBe("application/octet-stream");
	});

	test("artifactPathId generates stable file_ prefixed hashes", async () => {
		const a = await artifactPathId("src/index.ts");
		const b = await artifactPathId("src/index.ts");
		const c = await artifactPathId("src/other.ts");
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		expect(a).toMatch(/^file_[0-9a-f]{32}$/);
	});

	test("artifactPathsFromTranscript extracts tool file paths and saved image paths", () => {
		const raw = [
			JSON.stringify({ type: "assistant", content: "Done", toolCalls: [{ id: "1", name: "Write", input: { file_path: "out/hello.txt" } }] }),
			JSON.stringify({ type: "tool_result", toolCallId: "1", toolName: "Write", content: "saved: /tmp/pic.png" }),
		].join("\n");
		const paths = artifactPathsFromTranscript(raw);
		expect(paths).toContain("out/hello.txt");
		expect(paths).toContain("/tmp/pic.png");
	});

	test("mergeArtifactLists and haveArtifactsChanged detect metadata updates", () => {
		const prev = [{ id: "a", sha256: "111", size: 10 }];
		const merged = mergeArtifactLists(prev, [{ id: "a", sha256: "222", size: 12 }]);
		expect(merged).toEqual([{ id: "a", sha256: "222", size: 12 }]);
		expect(haveArtifactsChanged(prev, merged)).toBe(true);
		expect(haveArtifactsChanged(prev, [{ id: "a", sha256: "111", size: 10 }])).toBe(false);
	});

	test("buildContinuationMessages and buildContinuationPrompt format prior turns", () => {
		const msgs = buildContinuationMessages([
			{ role: "system", content: "ignored" },
			{ role: "user", content: "Hi" },
			{ role: "assistant", content: "Hello" },
		]);
		expect(msgs).toEqual([
			{ role: "user", content: "Hi" },
			{ role: "assistant", content: "Hello" },
		]);
		const prompt = buildContinuationPrompt("Next step?", { messages: msgs });
		expect(prompt).toContain("USER: Hi");
		expect(prompt).toContain("ASSISTANT: Hello");
		expect(prompt).toContain("New user message:\nNext step?");
		expect(buildContinuationPrompt("Plain", null)).toBe("Plain");
	});
});
