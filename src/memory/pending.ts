// Memory is advisory during a turn, but orderly shutdown gives outstanding
// writes a bounded opportunity to reach the store before the process exits.
const pending = new Set<Promise<void>>();

export function trackMemoryOperation<T>(operation: Promise<T>): Promise<T> {
	const settled = operation.then(() => {}, () => {});
	pending.add(settled);
	void settled.then(() => pending.delete(settled));
	return operation;
}

export async function flushPendingMemory(timeoutMs = 1_000): Promise<boolean> {
	const deadline = Date.now() + Math.max(0, timeoutMs);
	while (pending.size > 0) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) return false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const completed = await Promise.race([
				Promise.all([...pending]).then(() => true),
				new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), remaining); }),
			]);
			if (!completed) return false;
		} finally {
			clearTimeout(timer);
		}
	}
	return true;
}
