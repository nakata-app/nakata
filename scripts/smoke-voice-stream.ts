// Smoke test for the streaming voice module (src/voice/stream.ts).
// Verifies streamTts produces audio chunks and streamStt parses the protocol.
// Run: bun run scripts/smoke-voice-stream.ts

import { playWithBargeIn } from "../src/voice/barge.ts";
import { loadVoiceConfig } from "../src/voice/config.ts";
import { streamStt, streamTts } from "../src/voice/stream.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean) {
	if (cond) {
		pass++;
		console.log(`  ok   ${name}`);
	} else {
		fail++;
		console.log(`  FAIL ${name}`);
	}
}

const cfg = loadVoiceConfig();

// streamTts: should produce at least one audio chunk for a short phrase.
{
	const chunks: Uint8Array[] = [];
	const t0 = Date.now();
	await streamTts("Merhaba, bu bir test.", cfg, (c) => chunks.push(c), {}, undefined);
	const elapsed = Date.now() - t0;
	check("streamTts produced audio chunks", chunks.length > 0);
	check("streamTts chunks are non-empty", chunks.every((c) => c.length > 0));
	check(`streamTts completed (${elapsed}ms)`, elapsed > 0);
}

// streamStt: with a tiny max duration and no speech, should resolve (SILENT).
{
	let finalText: string | null = null;
	let silent = false;
	await streamStt(
		cfg,
		{
			onPartial: () => {},
			onFinal: (f) => (finalText = f),
			onSilent: () => (silent = true),
		},
		{ maxDuration: 2 },
		undefined,
	);
	check("streamStt resolved", true);
	check("streamStt reported silent (no speech in 2s)", silent || finalText !== null);
}

// playWithBargeIn: playing a short silent file should complete without barge-in.
{
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const silentWav = join(tmpdir(), `svelka-barge-test-${Date.now()}.wav`);
	// 0.2s of silence as a WAV (16kHz mono int16).
	const { execSync } = await import("node:child_process");
	execSync(
		`python3 -c "import wave,struct,numpy as np; d=np.zeros(3200,dtype=np.int16); w=wave.open('${silentWav}','wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(d.tobytes()); w.close()"`,
	);
	const interrupted = await playWithBargeIn(silentWav, cfg, {}, undefined);
	check("playWithBargeIn completed without barge-in", interrupted === false);
}

console.log(`\nsmoke-voice-stream: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
