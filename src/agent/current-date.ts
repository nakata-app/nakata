// The model has no clock. Without this every "today / yesterday / this week"
// question was answered from a guess (observed: a bot said "12 March 2026"
// on 29 October 2026). Built per user turn, outside the cacheable system
// prompt, so a long-lived (warm) CLI process never carries a stale date.

export function currentDateSection(now: Date = new Date(), timeZone?: string): string {
	const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).formatToParts(now);
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	const isoDate = `${get("year")}-${get("month")}-${get("day")}`;
	const weekday = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long" }).format(now);
	const longDate = new Intl.DateTimeFormat("en-US", { timeZone: zone, day: "numeric", month: "long", year: "numeric" }).format(now);
	const offsetMin = -new Date(now.toLocaleString("en-US", { timeZone: "UTC" })).getTime() +
		new Date(now.toLocaleString("en-US", { timeZone: zone })).getTime();
	const total = Math.round(offsetMin / 60000);
	const sign = total >= 0 ? "+" : "-";
	const abs = Math.abs(total);
	const offset = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
	return (
		"# Current date\n" +
		`Today is ${weekday}, ${longDate} (${isoDate}); local time ${get("hour")}:${get("minute")} (${zone}, ${offset}). ` +
		"Use this for any date or time reasoning; do not guess the date."
	);
}
