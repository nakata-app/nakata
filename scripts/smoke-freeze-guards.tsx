// Regression guards for the Windows long-session freeze paths.

process.env.SVELKA_ALTSCREEN = "0";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProgressEventBatcher } from "../src/tui2/shared/progress-batcher.ts";
import {
	capDisplayMessages,
	providerDisplayName,
	resolveTranscriptWindow,
	windowDisplayMessages,
} from "../src/tui2/shared/App.tsx";
import { persistedToDisplay, toolDiff } from "../src/tui2/shared/reducer.ts";
import { createSession, readSessionAsync } from "../src/session/store.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const tick = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
	check(
		"model picker keeps provider names without regrouping rows",
		providerDisplayName("deepseek-v4-pro") === "DeepSeek" &&
			providerDisplayName("gpt-5.6-sol") === "OAuth" &&
			providerDisplayName("grok-4.5") === "xAI" &&
			providerDisplayName("nvidia/nemotron-3-ultra-550b-a55b:free") ===
				"OpenRouter",
	);
	check(
		"missing transcript-window env keeps the bounded default",
		resolveTranscriptWindow(undefined) === 2000,
	);
	check(
		"empty transcript-window env keeps the bounded default",
		resolveTranscriptWindow("") === 2000,
	);
	check(
		"explicit zero remains the render-everything opt-out",
		resolveTranscriptWindow("0") === Number.POSITIVE_INFINITY,
	);
	check("positive transcript-window override is honored", resolveTranscriptWindow("24") === 24);
	const longTranscript = Array.from(
		{ length: 10_000 },
		(_, i) => ({ kind: "system" as const, text: `message ${i}` }),
	);
	const windowed = windowDisplayMessages(longTranscript, 60, false);
	check(
		"long transcripts are sliced before display grouping",
		windowed.committedMessages.length === 60 &&
			windowed.hiddenCount === 9_940 &&
			windowed.committedMessages[0]?.kind === "system" &&
			windowed.committedMessages[0].text === "message 9940",
	);
	const streamingWindow = windowDisplayMessages(
		[
			...longTranscript,
			// A streaming assistant carries live:true (applyEngineEvent sets it, done
			// clears it); canStillChange keys off that flag to pick the live tail.
			{ kind: "assistant" as const, text: "live tail", live: true },
		],
		60,
		true,
	);
	check(
		"streaming transcript keeps 60 committed messages plus the live tail",
		streamingWindow.committedMessages.length === 60 &&
			streamingWindow.liveMessage?.kind === "assistant" &&
			streamingWindow.liveMessage.text === "live tail",
	);
	// Ctrl+T backing: an infinite window reveals EVERY message and reports zero
	// hidden, so the toggle shows the whole transcript without touching the env.
	const fullWindow = windowDisplayMessages(
		longTranscript,
		Number.POSITIVE_INFINITY,
		false,
	);
	check(
		"Ctrl+T (infinite window) shows all messages with zero hidden",
		fullWindow.committedMessages.length === longTranscript.length &&
			fullWindow.hiddenCount === 0,
	);
	const persistedWindow = persistedToDisplay(
		Array.from(
			{ length: 10_000 },
			(_, i) => ({ type: "user" as const, content: `persisted ${i}` }),
		),
		60,
	);
	check(
		"resuming a long session retains only the display window",
		persistedWindow.length === 60 &&
			persistedWindow[0]?.kind === "user" &&
			persistedWindow[0].text === "persisted 9940",
	);
	check(
		"live display state cannot grow without bound",
		capDisplayMessages(longTranscript, 60).length <= 240,
	);
	check(
		"explicit unbounded transcript mode retains the full display state",
		capDisplayMessages(longTranscript, Number.POSITIVE_INFINITY).length ===
			longTranscript.length,
	);
	check(
		"async session reads preserve invalid-id behavior",
		(await readSessionAsync("not-a-session-id", process.cwd())).length === 0,
	);
	const sessionHome = mkdtempSync(join(tmpdir(), "svelka-freeze-session-"));
	try {
		const session = createSession(process.cwd(), sessionHome);
		const persisted = Array.from({ length: 1_024 }, (_, i) =>
			JSON.stringify({
				type: "user",
				content: `turn ${i}`,
				timestamp: new Date().toISOString(),
			}),
		).join("\n");
		writeFileSync(session.path, `${persisted}\n`);
		let heartbeat = false;
		setTimeout(() => {
			heartbeat = true;
		}, 0);
		const loaded = await readSessionAsync(
			session.id,
			process.cwd(),
			sessionHome,
		);
		check(
			"long async session parse yields to the TUI event loop",
			heartbeat && loaded.length === 1_024,
		);
	} finally {
		rmSync(sessionHome, { recursive: true, force: true });
	}

	const batches: number[] = [];
	const batcher = createProgressEventBatcher<number>(40, (items) => {
		batches.push(items.length);
	});
	for (let i = 0; i < 12; i++) {
		batcher.push(i);
		await tick(10);
	}
	await tick(60);
	batcher.dispose();
	check(
		"continuous reviewer progress flushes during the stream",
		batches.length >= 3,
	);
	check(
		"continuous reviewer progress never accumulates one unbounded batch",
		Math.max(0, ...batches) < 12,
	);

	const terminalBatches: number[] = [];
	const terminalBatcher = createProgressEventBatcher<number>(120, (items) => {
		terminalBatches.push(items.length);
	});
	for (let i = 0; i < 50; i++) terminalBatcher.push(i, true);
	await Promise.resolve();
	terminalBatcher.dispose();
	check(
		"simultaneous terminal worker events coalesce into one paint",
		terminalBatches.length === 1 && terminalBatches[0] === 50,
	);

	const hugeWrite = "line content\n".repeat(450_000);
	const diff = toolDiff("Write", { content: hugeWrite }) ?? "";
	check("large Write previews stay bounded", diff.length <= 64_000);

	// (MessageLine render checks removed with the dead React App component;
	// markdown rendering is covered by src/tui2/markdown*.test.*)

	console.error(`\nsmoke-freeze-guards: ${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

await main();
