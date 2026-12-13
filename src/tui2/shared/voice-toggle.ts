import type { ParsedKey } from "../../termio/parse-keypress.ts";

export interface VoiceToggleContext {
	enabled: boolean;
	text: string;
	eligible: boolean;
	recording: boolean;
	transcribing: boolean;
}

/** One press starts, the next stops. Release never changes recording state. */
export function voiceToggleAction(key: ParsedKey, context: VoiceToggleContext): "start" | "stop" | "consume" | null {
	if (!context.enabled || !context.eligible || context.transcribing || key.isPasted) return null;
	if (key.ctrl || key.meta || key.shift || key.option || key.super) return null;
	if (key.name !== "space" && key.sequence !== " ") return null;
	if (key.eventType === "release" || key.eventType === "repeat") return "consume";
	if (context.recording) return "stop";
	return context.text === "" ? "start" : null;
}
