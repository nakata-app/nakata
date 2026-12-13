import { readdirSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export type RecordCache<T> = Map<string, { stamp: string; record: T }>;

export function readJsonRecordsCached<T>(
	dir: string,
	read: (path: string) => T,
	cache: RecordCache<T>,
): T[] {
	const seen = new Set<string>();
	const records = readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.flatMap((name) => {
			const path = join(dir, name);
			try {
				const stat = statSync(path);
				const stamp = `${stat.mtimeMs}:${stat.size}`;
				seen.add(path);
				const hit = cache.get(path);
				if (hit?.stamp === stamp) return [hit.record];
				const record = read(path);
				cache.set(path, { stamp, record });
				return [record];
			} catch {
				return [];
			}
		});
	for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
	return records;
}

export async function primeJsonRecordsCache<T>(
	dir: string,
	parse: (raw: string) => T,
	cache: RecordCache<T>,
): Promise<void> {
	let names: string[];
	try {
		names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
	} catch {
		return;
	}
	for (const name of names) {
		const path = join(dir, name);
		try {
			const info = await stat(path);
			const stamp = `${info.mtimeMs}:${info.size}`;
			if (cache.get(path)?.stamp === stamp) continue;
			const record = parse(await readFile(path, "utf8"));
			cache.set(path, { stamp, record });
		} catch {
			continue;
		}
	}
}
