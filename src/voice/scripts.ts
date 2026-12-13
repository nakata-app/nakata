// Embedded Python voice scripts.
//
// The voice subsystem spawns several Python scripts (sherpa-onnx STT, VAD,
// edge-tts, wake word, GPT Live dictation). When svelka is compiled to a standalone
// binary (bun build --compile), those scripts must be embedded inside the
// binary or they won't exist on disk. Each script is imported with
// `with { type: "file" }`, which Bun embeds into the executable and resolves
// to a path at runtime.
//
// In standalone mode the embedded path is a virtual /$bunfs/... location that
// python3 cannot execute directly, so we materialize it to a temp file once and
// return that real path. In dev mode the import resolves to the real scripts/
// path and is returned as-is.

import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import voiceSttPy from "../../scripts/voice-stt.py" with { type: "file" };
import voiceVadPy from "../../scripts/voice-vad.py" with { type: "file" };
import voiceWakePy from "../../scripts/voice-wake.py" with { type: "file" };
import voiceStreamSttPy from "../../scripts/voice-stream-stt.py" with { type: "file" };
import voiceStreamTtsPy from "../../scripts/voice-stream-tts.py" with { type: "file" };
import voiceLivePy from "../../scripts/voice-live.py" with { type: "file" };

const IS_STANDALONE = import.meta.dir?.startsWith("/$bunfs/") === true;

/** Cache of materialized temp paths, keyed by script name. */
const materialized = new Map<string, string>();

/**
 * Resolve a Python script to a path python3 can execute. In standalone mode the
 * embedded bytes are written to a temp file (once) and that path is returned.
 */
function resolveScript(name: string, embeddedPath: string): string {
	if (!IS_STANDALONE) return embeddedPath;
	const cached = materialized.get(name);
	if (cached) return cached;
	const dir = mkdtempSync(join(tmpdir(), "svelka-scripts-"));
	const out = join(dir, name);
	writeFileSync(out, readFileSync(embeddedPath));
	materialized.set(name, out);
	return out;
}

export const VOICE_STT_SCRIPT = resolveScript("voice-stt.py", voiceSttPy);
export const VOICE_VAD_SCRIPT = resolveScript("voice-vad.py", voiceVadPy);
export const VOICE_WAKE_SCRIPT = resolveScript("voice-wake.py", voiceWakePy);
export const VOICE_STREAM_STT_SCRIPT = resolveScript(
	"voice-stream-stt.py",
	voiceStreamSttPy,
);
export const VOICE_STREAM_TTS_SCRIPT = resolveScript(
	"voice-stream-tts.py",
	voiceStreamTtsPy,
);
export const VOICE_LIVE_SCRIPT = resolveScript("voice-live.py", voiceLivePy);
