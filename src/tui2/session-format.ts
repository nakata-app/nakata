/**
 * Session/panel date formatting helpers, split out of the TUI entry so the
 * resume picker and session panel share one implementation.
 */

/** MM-DD HH:MM stamp for the resume panel. */
export function sessionStamp(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => n.toString().padStart(2, "0");
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Compact relative age like "3h", "2d", "5mo" for the resume panel. */
export function sessionAge(ms: number): string {
	const sec = Math.floor((Date.now() - ms) / 1000);
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr}h`;
	const day = Math.floor(hr / 24);
	if (day < 30) return `${day}d`;
	return `${Math.floor(day / 30)}mo`;
}
