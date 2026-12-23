import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { estimateModelCost, lookupModelPrice } from "./pricing.ts";
import { pickCheapestAdequate, type TaskProfile, type TaskPromptType } from "./router.ts";

type Sample = {
	at: number;
	provider: string;
	task: TaskPromptType;
	model: string;
	ms: number;
	result: "verified" | "failed" | "error";
};

export class RouteHistory {
	constructor(private dir = join(homedir(), ".svelka")) {}

	record(sample: Sample) {
		try {
			mkdirSync(this.dir, { recursive: true });
			appendFileSync(join(this.dir, "route-history.jsonl"), JSON.stringify(sample) + "\n", { mode: 0o600 });
		} catch { /* Routing must work with a read-only home. */ }
	}

	// Read a bounded tail even when several CLI processes share a ledger.
	private recent(): Sample[] {
		const rows: Sample[] = [];
		try {
			const fd = openSync(join(this.dir, "route-history.jsonl"), "r");
			try {
				const size = fstatSync(fd).size;
				const buf = Buffer.alloc(Math.min(size, 65536));
				const n = readSync(fd, buf, 0, buf.length, size - buf.length);
				for (const line of buf.toString("utf8", 0, n).split("\n").reverse()) {
					if (!line) continue;
					try {
						const r = JSON.parse(line);
						if (Number.isFinite(r?.at) && Number.isFinite(r.ms) && r.ms >= 0 &&
							["verified", "failed", "error"].includes(r.result)) rows.push(r);
					} catch { /* Partial concurrent write. */ }
				}
			} finally { closeSync(fd); }
		} catch { /* Cold start. */ }
		return rows;
	}

	choose(provider: string, task: TaskPromptType, profile: TaskProfile, current: string, candidates: string[]) {
		if (lookupModelPrice(current, provider)?.provider !== provider) return current;
		const now = Date.now();
		const history = this.recent().filter(r => r.provider === provider && r.task === task &&
			r.at <= now && now - r.at < 24 * 3600_000);
		const score = (model: string) => {
			const rows = history.filter(r => r.model === model).slice(0, 20);
			if (rows.length < 5) return;
			const times = rows.filter(r => r.result === "verified").map(r => r.ms).sort((a, b) => a - b);
			const success = times.length / rows.length;
			const errors = rows.filter(r => r.result === "error").length / rows.length;
			// Fast failures must never improve latency. Penalize unreliable routes.
			const median = times[Math.floor(times.length / 2)] ?? Infinity;
			return { success, errors, value: (median + 100) * (1 + errors) / success };
		};
		const base = score(current);
		if (!base) return current;
		const budget = estimateModelCost(current, profile.promptTokens, profile.outputTokens, provider);
		let best = current;
		let limit = base.value * 0.8;
		for (const model of candidates) {
			const stats = score(model);
			if (!stats || stats.success < Math.max(0.8, base.success) || stats.errors > base.errors ||
				stats.value >= limit) continue;
			const choice = pickCheapestAdequate(profile, [model]);
			if (!choice || choice.provider !== provider || choice.reason !== "cheapest adequate" ||
				choice.estimatedCost > budget) continue;
			best = model;
			limit = stats.value;
		}
		return best;
	}
}
