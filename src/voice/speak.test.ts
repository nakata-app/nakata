import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
	applyVoicePersona,
	createVoiceSpeaker,
	KANYE_VOICE_PERSONA,
	normalizeVoiceAlias,
	splitSpeechChunks,
	stripForSpeech,
	stripVoicePersona,
} from "./speak.ts";

describe("stripForSpeech", () => {
	test("strips fenced code blocks, tables, markdown, and raw URLs", () => {
		const md = [
			"## Build Complete",
			"",
			"Yo, I **fixed** the [parser](file:///tmp/a.ts) and ran `bun test`.",
			"",
			"```ts",
			"const secret = 123;",
			"```",
			"",
			"| col1 | col2 |",
			"| ---- | ---- |",
			"| a | b |",
			"",
			"See https://example.com/docs for details.",
		].join("\n");
		const out = stripForSpeech(md);
		expect(out).toContain("Build Complete");
		expect(out).toContain("fixed the parser");
		expect(out).toContain("bun test");
		expect(out).not.toContain("const secret");
		expect(out).not.toContain("col1");
		expect(out).not.toContain("https://example.com");
		expect(out).not.toContain("**");
	});

	test("returns empty string for code-only replies", () => {
		expect(stripForSpeech("```bash\nls -la\n```")).toBe("");
	});
});

describe("splitSpeechChunks", () => {
	test("chunks multi-sentence text within maxChars", () => {
		const text =
			"First sentence is here. Second sentence is also here. Third sentence wraps it up neatly.";
		const chunks = splitSpeechChunks(text, 55);
		expect(chunks.length).toBeGreaterThanOrEqual(2);
		for (const c of chunks) {
			expect(c.length).toBeLessThanOrEqual(55);
		}
		expect(chunks.join(" ")).toBe(text);
	});
});

describe("voice persona management", () => {
	test("applyVoicePersona is idempotent and stripVoicePersona restores exact base prompt", () => {
		const base = "You are Nakata.";
		const once = applyVoicePersona(base, "kanye");
		expect(once).toContain(KANYE_VOICE_PERSONA);
		const twice = applyVoicePersona(once, "kanye");
		expect(twice).toBe(once);
		expect(stripVoicePersona(twice)).toBe(base);
	});

	test("normalizeVoiceAlias maps ye/nakataye/claudeye to kanye", () => {
		expect(normalizeVoiceAlias("kanye")).toEqual({ voiceId: "kanye", persona: "kanye" });
		expect(normalizeVoiceAlias("ye")).toEqual({ voiceId: "kanye", persona: "kanye" });
		expect(normalizeVoiceAlias("NakataYe")).toEqual({ voiceId: "kanye", persona: "kanye" });
		expect(normalizeVoiceAlias("sonji")).toEqual({ voiceId: "sonji", persona: null });
	});
});

describe("createVoiceSpeaker", () => {
	test("synthesizes chunks via custom TTS endpoint, plays them in order, and cleans up temp WAVs", async () => {
		const fetchedBodies: Array<{ input: string; voice: string }> = [];
		const playedPayloads: string[] = [];
		const tempPaths: string[] = [];

		const speaker = createVoiceSpeaker({
			voice: "kanye",
			ttsUrl: "http://127.0.0.1:8885/v1/audio/speech",
			token: "unit-token",
			fetchImpl: async (_url, init) => {
				const auth = (init?.headers as Record<string, string>)?.Authorization;
				expect(auth).toBe("Bearer unit-token");
				const parsed = JSON.parse(String(init?.body)) as { input: string; voice: string };
				fetchedBodies.push(parsed);
				return new Response(Buffer.from(`WAV:${parsed.input}`), {
					status: 200,
					headers: { "Content-Type": "audio/wav" },
				});
			},
			playImpl: async (wavPath) => {
				tempPaths.push(wavPath);
				playedPayloads.push(readFileSync(wavPath, "utf8"));
			},
		});

		await speaker.speak(
			"First sentence is here and clear. ".repeat(8) + "Final punchline.",
		);

		expect(fetchedBodies.length).toBeGreaterThanOrEqual(2);
		expect(fetchedBodies[0]?.voice).toBe("kanye");
		expect(playedPayloads.length).toBe(fetchedBodies.length);
		expect(playedPayloads[0]).toContain("First sentence");
		// Every temp file must be removed after playback.
		for (const p of tempPaths) {
			expect(existsSync(p)).toBe(false);
		}
		expect(speaker.isSpeaking()).toBe(false);
	});

	test("stop() aborts active playback and cleans up temp file without firing onError", async () => {
		let errorFired = false;
		let playedPath = "";
		let releasePlay: (() => void) | null = null;

		const speaker = createVoiceSpeaker({
			voice: "kanye",
			ttsUrl: "http://127.0.0.1:8885/v1/audio/speech",
			token: "unit-token",
			fetchImpl: async () =>
				new Response(Buffer.from("RIFF"), { status: 200 }),
			playImpl: async (wavPath, _cfg, signal) => {
				playedPath = wavPath;
				await new Promise<void>((resolve, reject) => {
					releasePlay = resolve;
					signal?.addEventListener("abort", () => reject(new Error("aborted")), {
						once: true,
					});
				});
			},
			onError: () => {
				errorFired = true;
			},
		});

		const p = speaker.speak("Hold on let me finish.");
		// Wait a tick for playImpl to start.
		await new Promise((r) => setTimeout(r, 20));
		expect(speaker.isSpeaking()).toBe(true);
		speaker.stop();
		await p;

		expect(errorFired).toBe(false);
		expect(speaker.isSpeaking()).toBe(false);
		expect(playedPath).not.toBe("");
		expect(existsSync(playedPath)).toBe(false);
		void releasePlay;
	});
});
