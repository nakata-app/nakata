export interface CacheQuote {
	tag: string;
	read: number;
	minimum: number;
	date: string;
}

export interface EndpointPrice {
	tag: string;
	status: number;
	context_length: number;
	supported_parameters?: string[];
	pricing: { input_cache_read?: string };
}

// Prices are USD per million input tokens. Missing prices are not free.
export function cacheQuote(
	endpoints: EndpointPrice[], primary: string, minContext: number, date: string,
): CacheQuote | undefined {
	const prices = new Map<string, number>();
	for (const e of endpoints) {
		const raw = e.pricing?.input_cache_read;
		if (e.status !== 0 || !(e.context_length >= minContext) ||
			!e.supported_parameters?.includes("tools") ||
			typeof raw !== "string" || !raw.trim()) continue;
		const value = Number(raw) * 1e6;
		if (Number.isFinite(value) && value >= 0) prices.set(e.tag, value);
	}
	const read = prices.get(primary);
	if (read === undefined) return;
	return { tag: primary, read, minimum: Math.min(...prices.values()), date };
}

export function activeCacheQuote(raw: unknown, routing?: Record<string, unknown>): CacheQuote | undefined {
	if (!raw || typeof raw !== "object") return;
	const q = raw as CacheQuote;
	if (!Array.isArray(routing?.order) || routing.order[0] !== q.tag ||
		typeof q.tag !== "string" || !q.tag ||
		(Array.isArray(routing.only) && !routing.only.includes(q.tag)) ||
		!Number.isFinite(q.read) || !Number.isFinite(q.minimum) ||
		q.minimum < 0 || q.read < q.minimum ||
		typeof q.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(q.date)) return;
	return q;
}
