import { afterEach, expect, test } from "bun:test";
import type { CommandContext } from "../types.ts";
import { listenCommand } from "./listen.ts";
import { voiceCommand } from "./voice.ts";
import { wakeCommand } from "./wake.ts";

const ctx = {} as CommandContext;
const voiceEnv = [
	"SVELKA_VOICE_LOCAL",
	"SVELKA_VOICE_INPUT_DEVICE",
	"SVELKA_LIVE_KEY",
	"OPENAI_API_KEY",
	"SVELKA_VOICE_REALTIME",
	"SVELKA_VOICE_REALTIME_MODEL",
];

afterEach(() => {
	for (const key of voiceEnv) delete process.env[key];
});

test("/voice status names GPT Live as the canonical transport even when legacy local mode is set", async () => {
	process.env.SVELKA_VOICE_LOCAL = "1";
	process.env.SVELKA_VOICE_INPUT_DEVICE = "Mac Microphone";
	process.env.OPENAI_API_KEY = "present";
	const result = await voiceCommand.execute({ args: ["status"], raw: "/voice status" }, ctx);
	expect(result.isError).toBe(false);
	expect(result.content).toContain("canonical transport: GPT Live (gpt-live-1)");
	expect(result.content).toContain("HTML/iPhone");
	expect(result.content).toContain("this exact Nakata session");
	expect(result.content).toContain("local STT/wake-word input is retired");
	expect(result.content).not.toContain("Qwen-Omni");
});

test("legacy Qwen realtime env cannot change /voice away from GPT Live", async () => {
	process.env.SVELKA_VOICE_REALTIME = "1";
	process.env.SVELKA_VOICE_REALTIME_MODEL = "qwen3-omni-flash-realtime";
	const result = await voiceCommand.execute({ args: ["status"], raw: "/voice status" }, ctx);
	expect(result.content).toContain("GPT Live (gpt-live-1)");
	expect(result.content).toContain("Qwen realtime is not used");
});

test("/voice lora explains the GPT Live HTML bridge without reporting an error", async () => {
	const result = await voiceCommand.execute({ args: ["lora"], raw: "/voice lora" }, ctx);
	expect(result.isError).toBe(false);
	expect(result.content).toContain("GPT Live HTML/iPhone client");
	expect(result.content).toContain("current session");
});

test("legacy /listen and /wake no longer start local STT", async () => {
	const listen = await listenCommand.execute({ args: [], raw: "/listen" }, ctx);
	const wake = await wakeCommand.execute({ args: ["on"], raw: "/wake on" }, ctx);
	expect(listen.content).toContain("Local STT has been retired");
	expect(listen.content).toContain("/voice on");
	expect(wake.content).toContain("Local wake-word/STT has been retired");
	expect(wake.content).toContain("GPT Live");
});
