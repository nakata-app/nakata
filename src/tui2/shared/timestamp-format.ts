// Timestamp presentation is shared without importing UI hooks or controllers.
import { stringWidth } from "../../termio/stringWidth.ts";

// message timestamp: "2:30 PM"; click expands it with the date.
// Fixed display width so "9:05 AM" and "11:59 PM" share the same right edge
// (resize + user/assistant rows stay glued; variable hour digits were shifting).
const TIME_DISPLAY_WIDTH = 8;

// widest: "12:59 PM"

function formatTime(ts: number, locale?: string, exact = false): string {
	return new Date(ts).toLocaleTimeString(locale, {
		hour: "numeric",
		minute: "2-digit",
		...(exact ? { second: "2-digit" as const } : {}),
	});
}

function padTimeDisplay(time: string): string {
	const w = stringWidth(time);
	if (w >= TIME_DISPLAY_WIDTH) return time;
	return " ".repeat(TIME_DISPLAY_WIDTH - w) + time;
}

export function formatMessageTimestamp(
	ts: number,
	showDate: boolean,
	fullDate = false,
	locale?: string,
): string {
	const time = formatTime(ts, locale, false);
	if (!showDate) return padTimeDisplay(time);
	const exactTime = formatTime(ts, locale, true);
	const date = new Date(ts).toLocaleDateString(locale, {
		...(fullDate ? { weekday: "long" as const } : {}),
		month: fullDate ? "long" : "short",
		day: "numeric",
		year: "numeric",
	});
	// Intl uses the runtime's local timezone by default. We intentionally do not
	// pass timeZone, so timestamp activation never silently converts to UTC.
	return `${date} · ${exactTime}`;
}
