// Voice subsystem: OpenAI-compatible STT/TTS HTTP clients + configurable audio
// capture/playback, VAD recorder, wake word detector, and continuous voice loop.

export {
	canRecord,
	isVoiceReady,
	loadVoiceConfig,
	type VoiceConfig,
} from "./config.ts";
export { transcribe } from "./stt.ts";
export { synthesize } from "./tts.ts";
export { buildCommand, play, recordTo } from "./audio.ts";
export { recordVad, type VadResult, type VadOptions } from "./vad.ts";
export {
	streamStt,
	streamTts,
	type StreamSttOptions,
	type StreamSttCallbacks,
	type StreamTtsOptions,
} from "./stream.ts";
export {
	playWithBargeIn,
	type BargeOptions,
} from "./barge.ts";
export {
	startWakeListener,
	DEFAULT_WAKE_CONFIG,
	normalizeUtterance,
	isStopPhrase,
	type WakeConfig,
	type WakeCallbacks,
} from "./wake.ts";
