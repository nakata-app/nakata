export type VoiceCaptureMode = "toggle" | "hold";
export type VoiceInputState = "idle" | "recording" | "stopping";
export type VoiceKeyAction = "start" | "stop" | "stop-and-submit" | "cancel";

type VoiceKey = {
	ctrl: boolean;
	meta: boolean;
	escape: boolean;
	return: boolean;
};

export function voiceKeyAction(
	state: VoiceInputState,
	input: string,
	key: VoiceKey,
	keyName: string | undefined,
	eventType: "press" | "repeat" | "release" | undefined,
	mode: VoiceCaptureMode,
): VoiceKeyAction | null {
	if (state !== "idle" && key.escape) return "cancel";
	if (state === "recording" && key.return) return "stop-and-submit";

	const ctrlSpace = key.ctrl && !key.meta && (input === " " || keyName === "space");
	const f8 = keyName === "f8";
	if (!ctrlSpace && !f8) return null;

	if (mode === "hold" && ctrlSpace) {
		if (eventType === "release") return state === "recording" ? "stop" : null;
		if (eventType === "repeat") return null;
		return state === "idle" ? "start" : null;
	}

	if (eventType === "release") return null;
	if (state === "idle") return "start";
	if (state === "recording") return "stop";
	return null;
}

export function voiceTranscriptDestination(
	autoSend: boolean,
	submitAfterStop: boolean,
): "draft" | "submit" {
	return autoSend || submitAfterStop ? "submit" : "draft";
}

export function mergeVoiceTranscript(
	value: string,
	cursor: number,
	anchor: number | null,
	transcript: string,
): { value: string; cursor: number } {
	const spoken = transcript.trim();
	if (!spoken) return { value, cursor };

	const start = anchor === null ? cursor : Math.min(anchor, cursor);
	const end = anchor === null ? cursor : Math.max(anchor, cursor);
	const left = value.slice(0, start);
	const right = value.slice(end);
	const prefix = left && !/\s$/.test(left) ? " " : "";
	const suffix = right && !/^\s/.test(right) ? " " : "";
	return {
		value: `${left}${prefix}${spoken}${suffix}${right}`,
		cursor: start + prefix.length + spoken.length,
	};
}
