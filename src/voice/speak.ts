// Spoken reply controller for Nakata custom local TTS voices (e.g. Kanye /
// NakataYe via http://127.0.0.1:8885/v1/audio/speech). Cleans markdown/code
// into natural speech chunks, pipelines synthesis of chunk N+1 while chunk N
// plays via afplay, and supports instant barge-in cancellation via AbortSignal.

import { spawnSync } from "node:child_process";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { play } from "./audio.ts";
import { loadVoiceConfig, type VoiceConfig } from "./config.ts";

export const DEFAULT_CUSTOM_TTS_URL = "http://127.0.0.1:8885/v1/audio/speech";
const MAX_SPOKEN_CHARS = 900;
const DEFAULT_CHUNK_CHARS = 220;

const PERSONA_START = "<!-- NAKATA_VOICE_PERSONA:START -->";
const PERSONA_END = "<!-- NAKATA_VOICE_PERSONA:END -->";

export type VoicePersonaId = "kanye";

export const KANYE_VOICE_PERSONA = [
	"Voice Persona Active: NakataYe (Kanye West / Ye).",
	"- Your spoken replies are read aloud through a Kanye West voice clone on the user's machine.",
	"- Match the user's language (Turkish or English). Deliver prose with bold, confident, visionary, rhythmic Ye energy — witty, punchy, direct.",
	"- Keep spoken prose tight (usually 2-4 crisp sentences) unless the user asks for an extended explanation.",
	"- Put code, diffs, commands, and long logs inside fenced code blocks so speech playback skips them cleanly; summarize what you built or found out loud in natural spoken words.",
	"- Never compromise technical accuracy, verification rigor, or safety rules for style.",
].join("\n");

const VOICE_PERSONAS: Record<VoicePersonaId, string> = {
	kanye: KANYE_VOICE_PERSONA,
};

let cachedLaunchAgentToken: string | null | undefined;

export function isLoopbackUrl(rawUrl: string): boolean {
	try {
		const u = new URL(rawUrl);
		return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
	} catch {
		return false;
	}
}

export function resolveCustomTtsUrl(env: NodeJS.ProcessEnv = process.env): string {
	const explicit =
		env.SVELKA_CUSTOM_TTS_URL?.trim() ||
		env.NAKATA_CUSTOM_TTS_URL?.trim();
	if (explicit) return explicit;
	const ttsUrl = env.SVELKA_TTS_URL?.trim();
	if (ttsUrl && !ttsUrl.startsWith("https://api.openai.com/")) {
		return ttsUrl;
	}
	return DEFAULT_CUSTOM_TTS_URL;
}

function readLaunchAgentCustomTtsToken(): string {
	if (cachedLaunchAgentToken !== undefined) {
		return cachedLaunchAgentToken ?? "";
	}
	try {
		const plistPath = join(
			homedir(),
			"Library",
			"LaunchAgents",
			"app.nakata.custom-tts.plist",
		);
		if (!existsSync(plistPath)) {
			cachedLaunchAgentToken = null;
			return "";
		}
		const res = spawnSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
			encoding: "utf8",
			timeout: 1500,
		});
		if (res.status !== 0 || !res.stdout) {
			cachedLaunchAgentToken = null;
			return "";
		}
		const parsed = JSON.parse(res.stdout) as {
			EnvironmentVariables?: Record<string, unknown>;
		};
		const tok = parsed.EnvironmentVariables?.NAKATA_CUSTOM_TTS_TOKEN;
		cachedLaunchAgentToken = typeof tok === "string" ? tok.trim() : null;
		return cachedLaunchAgentToken ?? "";
	} catch {
		cachedLaunchAgentToken = null;
		return "";
	}
}

export function resolveCustomTtsToken(
	ttsUrl: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const fromEnv =
		env.NAKATA_CUSTOM_TTS_TOKEN?.trim() ||
		env.SVELKA_CUSTOM_TTS_TOKEN?.trim() ||
		env.SVELKA_VOICE_KEY?.trim();
	if (fromEnv) return fromEnv;
	if (isLoopbackUrl(ttsUrl)) {
		return readLaunchAgentCustomTtsToken();
	}
	return "";
}

/**
 * Strip markdown formatting, fenced code blocks, tables, and raw URLs so
 * spoken replies sound natural when synthesized.
 */
export function stripForSpeech(markdown: string, maxChars = MAX_SPOKEN_CHARS): string {
	if (!markdown) return "";
	let text = markdown;
	// Remove fenced code blocks completely.
	text = text.replace(/```[\s\S]*?```/g, " ");
	// Remove markdown table rows (lines starting with |).
	text = text.replace(/^\s*\|.*\|\s*$/gm, " ");
	// Convert markdown links [label](url) -> label.
	text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
	// Remove raw URLs (http/https/file).
	text = text.replace(/\b(?:https?|file):\/\/\S+/gi, " ");
	// Strip inline code backticks while keeping readable identifier text.
	text = text.replace(/`([^`]+)`/g, "$1");
	// Strip headings, blockquotes, list markers, and emphasis markers.
	text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
	text = text.replace(/^\s*>\s?/gm, "");
	text = text.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "");
	text = text.replace(/[*_~]+/g, "");
	// Remove HTML comments/tags.
	text = text.replace(/<!--[\s\S]*?-->/g, " ");
	text = text.replace(/<\/?[a-z][^>]*>/gi, " ");
	// Normalize whitespace and newlines into sentence pauses.
	text = text.replace(/\n{2,}/g, ". ");
	text = text.replace(/\n/g, " ");
	text = text.replace(/\s+/g, " ").trim();
	text = text.replace(/\.\s*\./g, ".");
	if (!text) return "";
	if (text.length <= maxChars) return text;
	const cut = text.slice(0, maxChars);
	const lastStop = Math.max(
		cut.lastIndexOf(". "),
		cut.lastIndexOf("! "),
		cut.lastIndexOf("? "),
	);
	if (lastStop > maxChars * 0.5) {
		return cut.slice(0, lastStop + 1).trim();
	}
	return cut.trim();
}

/**
 * Split cleaned speech text into natural sentence chunks so the first chunk
 * starts playing quickly while subsequent chunks pre-synthesize in parallel.
 */
export function splitSpeechChunks(
	text: string,
	maxChars = DEFAULT_CHUNK_CHARS,
): string[] {
	const cleaned = text.replace(/\s+/g, " ").trim();
	if (!cleaned) return [];
	if (cleaned.length <= maxChars) return [cleaned];

	const sentences = cleaned.split(/(?<=[.!?])\s+/).filter(Boolean);
	const chunks: string[] = [];
	let current = "";

	const pushPart = (part: string) => {
		if (!part) return;
		if (!current) {
			current = part;
			return;
		}
		if (current.length + 1 + part.length <= maxChars) {
			current = `${current} ${part}`;
			return;
		}
		chunks.push(current);
		current = part;
	};

	for (const sentence of sentences) {
		if (sentence.length <= maxChars) {
			pushPart(sentence);
			continue;
		}
		// Break an extra-long sentence on clauses or word boundaries.
		const words = sentence.split(/\s+/);
		let sub = "";
		for (const word of words) {
			if (!sub) {
				sub = word;
			} else if (sub.length + 1 + word.length <= maxChars) {
				sub = `${sub} ${word}`;
			} else {
				pushPart(sub);
				sub = word;
			}
		}
		if (sub) pushPart(sub);
	}
	if (current) chunks.push(current);
	return chunks;
}

export function stripVoicePersona(systemPrompt: string): string {
	const startIdx = systemPrompt.indexOf(PERSONA_START);
	if (startIdx === -1) return systemPrompt;
	const endIdx = systemPrompt.indexOf(PERSONA_END, startIdx);
	if (endIdx === -1) return systemPrompt.slice(0, startIdx).trimEnd();
	const before = systemPrompt.slice(0, startIdx).trimEnd();
	const after = systemPrompt.slice(endIdx + PERSONA_END.length).trimStart();
	return after ? `${before}\n\n${after}` : before;
}

export function applyVoicePersona(
	systemPrompt: string,
	personaId: VoicePersonaId | null,
): string {
	const base = stripVoicePersona(systemPrompt);
	if (!personaId) return base;
	const body = VOICE_PERSONAS[personaId];
	if (!body) return base;
	const block = `${PERSONA_START}\n${body}\n${PERSONA_END}`;
	return base ? `${base}\n\n${block}` : block;
}

export function normalizeVoiceAlias(raw: string): {
	voiceId: string;
	persona: VoicePersonaId | null;
} {
	const key = raw.trim().toLowerCase();
	if (key === "kanye" || key === "ye" || key === "nakataye" || key === "claudeye") {
		return { voiceId: "kanye", persona: "kanye" };
	}
	return { voiceId: key || "kanye", persona: null };
}

export interface VoiceSpeaker {
	speak: (rawMarkdown: string) => Promise<void>;
	stop: () => void;
	setVoice: (voiceId: string) => void;
	getVoice: () => string;
	isSpeaking: () => boolean;
}

export interface CreateVoiceSpeakerOptions {
	voice?: string;
	ttsUrl?: string;
	token?: string;
	playCmd?: string;
	fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
	playImpl?: (path: string, config: VoiceConfig, signal?: AbortSignal) => Promise<void>;
	onError?: (err: Error) => void;
}

export function createVoiceSpeaker(opts: CreateVoiceSpeakerOptions = {}): VoiceSpeaker {
	let activeVoice = opts.voice?.trim() || "kanye";
	let activeAc: AbortController | null = null;
	let seq = 0;

	const fetchFn = opts.fetchImpl ?? fetch;
	const playFn = opts.playImpl ?? play;

	const fetchChunk = async (
		text: string,
		voice: string,
		signal: AbortSignal,
	): Promise<Uint8Array> => {
		const ttsUrl = opts.ttsUrl ?? resolveCustomTtsUrl();
		const token = opts.token ?? resolveCustomTtsToken(ttsUrl);
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (token) {
			headers.Authorization = `Bearer ${token}`;
		}
		const res = await fetchFn(ttsUrl, {
			method: "POST",
			headers,
			body: JSON.stringify({
				input: text,
				voice,
				response_format: "wav",
			}),
			signal,
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			throw new Error(`TTS HTTP ${res.status}: ${detail.slice(0, 160)}`);
		}
		return new Uint8Array(await res.arrayBuffer());
	};

	const stop = () => {
		if (activeAc) {
			activeAc.abort();
			activeAc = null;
		}
	};

	const speak = async (rawMarkdown: string): Promise<void> => {
		stop();
		const cleaned = stripForSpeech(rawMarkdown);
		const chunks = splitSpeechChunks(cleaned);
		if (chunks.length === 0) return;

		const ac = new AbortController();
		activeAc = ac;
		const voice = activeVoice;
		const baseConfig = loadVoiceConfig();
		const playConfig: VoiceConfig = opts.playCmd
			? { ...baseConfig, playCmd: opts.playCmd }
			: baseConfig;

		try {
			// Pipeline synthesis: fetch chunk i+1 while playing chunk i.
			let nextAudioPromise: Promise<Uint8Array> | null = fetchChunk(
				chunks[0]!,
				voice,
				ac.signal,
			);
			for (let i = 0; i < chunks.length; i++) {
				if (ac.signal.aborted) break;
				const currentAudio = await nextAudioPromise!;
				if (ac.signal.aborted) break;
				nextAudioPromise =
					i + 1 < chunks.length
						? fetchChunk(chunks[i + 1]!, voice, ac.signal)
						: null;
				// Prevent unhandled rejection if playback aborts before nextAudioPromise is awaited.
				nextAudioPromise?.catch(() => {});

				const tmpPath = join(
					tmpdir(),
					`nakata-voice-${process.pid}-${Date.now()}-${++seq}.wav`,
				);
				try {
					writeFileSync(tmpPath, currentAudio);
					await playFn(tmpPath, playConfig, ac.signal);
				} finally {
					try {
						if (existsSync(tmpPath)) unlinkSync(tmpPath);
					} catch {
						// best effort cleanup
					}
				}
			}
		} catch (err) {
			if (!ac.signal.aborted) {
				opts.onError?.(err instanceof Error ? err : new Error(String(err)));
			}
		} finally {
			if (activeAc === ac) {
				activeAc = null;
			}
		}
	};

	return {
		speak,
		stop,
		setVoice: (voiceId: string) => {
			if (voiceId.trim()) activeVoice = voiceId.trim();
		},
		getVoice: () => activeVoice,
		isSpeaking: () => activeAc !== null,
	};
}
