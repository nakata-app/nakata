// Lazy embedded Python helper for the active GPT Live voice dictation path.
// Kept separate from src/voice/scripts.ts so nakata.bin embeds only voice-live.py
// (not the 5 retired local STT/VAD/wake/stream scripts) and materializes a temp
// file only when the user actually starts dictation (never at TUI startup).

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import voiceLivePy from "../../scripts/voice-live.py" with { type: "file" };

const IS_STANDALONE = import.meta.dir?.startsWith("/$bunfs/") === true;
let materializedPath: string | null = null;

export function resolveVoiceLiveScript(): string {
	if (!IS_STANDALONE) return voiceLivePy;
	if (materializedPath) return materializedPath;
	const dir = mkdtempSync(join(tmpdir(), "svelka-scripts-"));
	const out = join(dir, "voice-live.py");
	writeFileSync(out, readFileSync(voiceLivePy));
	materializedPath = out;
	return out;
}
