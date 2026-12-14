// Voice (speech-to-text + text-to-speech) configuration. OpenAI-compatible by
// default; every endpoint/command is env-overridable. The actual audio capture
// (a recorder binary) and playback are the platform-specific pieces; the HTTP
// clients here are provider-neutral and unit-testable.

export interface VoiceConfig {
	/** OpenAI-compatible speech-to-text endpoint (multipart). */
	sttUrl: string;
	/** OpenAI-compatible text-to-speech endpoint (JSON). */
	ttsUrl: string;
	sttModel: string;
	ttsModel: string;
	/** TTS voice id (provider-specific). */
	voice: string;
	/** Bearer key for the STT/TTS provider (never printed). */
	apiKey: string;
	/** Shell command template to record mic audio to a file ({out} placeholder). */
	recordCmd: string;
	/** Shell command template to play an audio file ({in} placeholder). */
	playCmd: string;
	/** Submit immediately after transcription instead of inserting into the draft. */
	autoSend: boolean;
	/** Toggle is portable; hold uses Kitty key-release events when available. */
	captureMode: "toggle" | "hold";
	/** sounddevice input device name or index; empty uses the system default. */
	inputDevice: string;
	/** Use local offline STT/TTS (sherpa-onnx + macOS say) instead of HTTP. */
	local: boolean;
	/** Stream STT/TTS chunk-by-chunk (near-real-time) instead of whole-file. */
	stream: boolean;
}

const OPENAI_BASE = "https://api.openai.com/v1";

export function loadVoiceConfig(): VoiceConfig {
	const base = process.env.SVELKA_VOICE_BASE_URL ?? OPENAI_BASE;
	const requestedCaptureMode = process.env.SVELKA_VOICE_CAPTURE_MODE;
	return {
		sttUrl: process.env.SVELKA_STT_URL ?? `${base}/audio/transcriptions`,
		ttsUrl: process.env.SVELKA_TTS_URL ?? `${base}/audio/speech`,
		sttModel: process.env.SVELKA_STT_MODEL ?? "whisper-1",
		ttsModel: process.env.SVELKA_TTS_MODEL ?? "tts-1",
		voice: process.env.SVELKA_TTS_VOICE ?? "alloy",
		apiKey:
			process.env.SVELKA_VOICE_KEY ?? process.env.OPENAI_API_KEY ?? "",
		// {out}/{in} are substituted with a temp file path at call time. Default
		// playback uses afplay (built into macOS); recording has no portable
		// default, so it must be set explicitly (else voice input degrades to text).
		recordCmd: process.env.SVELKA_VOICE_RECORD_CMD ?? "",
		playCmd: process.env.SVELKA_VOICE_PLAY_CMD ?? "afplay {in}",
		autoSend: process.env.SVELKA_VOICE_AUTO_SEND === "1",
		captureMode: requestedCaptureMode === "hold" ? "hold" : "toggle",
		inputDevice: process.env.SVELKA_VOICE_INPUT_DEVICE ?? "",
		local: process.env.SVELKA_VOICE_LOCAL === "1",
		stream: process.env.SVELKA_VOICE_STREAM === "1",
	};
}
/** STT/TTS are usable once an endpoint + key are present. */
export function isVoiceReady(c: VoiceConfig = loadVoiceConfig()): boolean {
	if (c.local) return true;
	return !!c.apiKey && !!c.sttUrl && !!c.ttsUrl;
}

/** True when mic capture is wired (a record command is configured). */
export function canRecord(c: VoiceConfig = loadVoiceConfig()): boolean {
	return c.recordCmd.includes("{out}");
}
