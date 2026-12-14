import { hasControl } from "./security.ts";

// Shared owner control-command classifier for gateway channels (iMessage,
// WhatsApp). Matches on the whole trimmed, lowercased message so a normal
// message that merely contains "stop" never trips it.

// Rakam kisayollari (karar, 2026-07-25): 1 = BASLAT, 2 = DURDUR.
// Onceki kurulumda ters bagliydi ("1" durduruyordu) ve sohbet yanlislikla
// susturulmustu; yon duzeltildi.
const PAUSE_CMDS = new Set([
	"stop agent",
	"agent stop",
	"dur agent",
	"agent dur",
	"2",
	"2 dur",
]);

const RESUME_CMDS = new Set([
	"start agent",
	"agent start",
	"basla agent",
	"başla agent",
	"devam agent",
	"agent devam",
	"resume agent",
	"1",
	"1 basla",
	"1 başla",
]);

/** Classify an owner message as a pause/resume control command, or null. */
export function controlCommand(text: string): "pause" | "resume" | null {
	if (typeof text !== "string" || Buffer.byteLength(text) > 128 || hasControl(text)) return null;
	const t = text.trim().toLowerCase();
	if (PAUSE_CMDS.has(t)) return "pause";
	if (RESUME_CMDS.has(t)) return "resume";
	return null;
}
