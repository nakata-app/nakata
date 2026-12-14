/**
 * Live-run benchmark aggregation: the re-score-from-stored-results path.
 *
 * Normalizes already-recorded harness runs into one uniform record and
 * aggregates pass-rate (with a Wilson 95% score interval, the same discipline
 * labs/blind-arena.mjs applies to red-team cells), cost and token accounting —
 * WITHOUT re-running any model. The stored run files are the source of truth;
 * this module reads them, it never spends a provider call. Unlike the rest of
 * src/bench (SvelkaBench), these are LIVE measurements, not simulated
 * orchestration, so they are never mixed with simulation episode results.
 */

export interface BenchRunRecord {
	/** Harness identity under test (e.g. nakata, or any other harness label). */
	harness: string;
	/** Suite/goal the run belonged to. */
	suite: string;
	/** Task id within the suite. */
	task: string;
	/** Model the harness used, when recorded. */
	model: string | null;
	/** Authoritative pass signal: the quality check when present, else clean exit. */
	pass: boolean;
	/** Provider cost of the run in USD, when recorded. */
	costUsd: number | null;
	inputTokens: number | null;
	outputTokens: number | null;
	wallMs: number | null;
}

export interface WilsonInterval {
	lo: number;
	hi: number;
}

/** Wilson score interval for a binomial proportion (z=1.96 ≈ 95%). Pure. */
export function wilsonInterval(passed: number, total: number, z = 1.96): WilsonInterval {
	if (total <= 0) return { lo: 0, hi: 0 };
	const p = passed / total;
	const z2 = z * z;
	const denom = 1 + z2 / total;
	const center = (p + z2 / (2 * total)) / denom;
	const margin = (z / denom) * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
	return { lo: Math.max(0, center - margin), hi: Math.min(1, center + margin) };
}

export interface BenchAggregate {
	group: string;
	n: number;
	passed: number;
	passRate: number;
	wilson95: WilsonInterval;
	meanCostUsd: number | null;
	meanInputTokens: number | null;
	meanOutputTokens: number | null;
	/** Total recorded cost divided by passes; null with zero passes or no cost data. */
	costPerPass: number | null;
	meanWallMs: number | null;
}

function mean(values: Array<number | null>): number | null {
	const nums = values.filter((v): v is number => typeof v === "number");
	return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
}

/**
 * Aggregate records into groups (pure). `key` names each record's group, so the
 * same records re-aggregate by harness, by harness+model, or by task without
 * re-running anything.
 */
export function aggregateBenchRuns(
	records: BenchRunRecord[],
	key: (record: BenchRunRecord) => string,
): BenchAggregate[] {
	const groups = new Map<string, BenchRunRecord[]>();
	for (const record of records) {
		const group = key(record);
		const list = groups.get(group);
		if (list) list.push(record);
		else groups.set(group, [record]);
	}
	const out: BenchAggregate[] = [];
	for (const [group, rows] of groups) {
		const passed = rows.filter((r) => r.pass).length;
		const costs = rows.map((r) => r.costUsd).filter((v): v is number => typeof v === "number");
		const totalCost = costs.reduce((a, b) => a + b, 0);
		out.push({
			group,
			n: rows.length,
			passed,
			passRate: rows.length ? passed / rows.length : 0,
			wilson95: wilsonInterval(passed, rows.length),
			meanCostUsd: mean(rows.map((r) => r.costUsd)),
			meanInputTokens: mean(rows.map((r) => r.inputTokens)),
			meanOutputTokens: mean(rows.map((r) => r.outputTokens)),
			costPerPass: passed > 0 && costs.length > 0 ? totalCost / passed : null,
			meanWallMs: mean(rows.map((r) => r.wallMs)),
		});
	}
	return out.sort((a, b) => b.passRate - a.passRate || a.group.localeCompare(b.group));
}

interface CliHarnessResult {
	cli?: unknown;
	caseId?: unknown;
	ok?: unknown;
	qualityOk?: unknown;
	verifyOk?: unknown;
	costUsd?: unknown;
	inputTokens?: unknown;
	outputTokens?: unknown;
	model?: unknown;
	durationMs?: unknown;
	answerPreview?: unknown;
	error?: unknown;
	cmd?: unknown;
	dryRun?: unknown;
}
interface CliHarnessSummary {
	goal?: unknown;
	dryRun?: unknown;
	results?: unknown;
}

const num = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;
const str = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

function extractModelFromCmd(cmd: unknown): string | null {
	if (!Array.isArray(cmd)) return null;
	for (let i = 0; i < cmd.length - 1; i++) {
		if (cmd[i] === "--model" || cmd[i] === "-m") {
			const m = str(cmd[i + 1]);
			if (m) return m;
		}
	}
	return null;
}

function isDryRunRow(raw: CliHarnessResult): boolean {
	if (raw.dryRun === true) return true;
	return (
		raw.durationMs === 0 &&
		raw.ok === true &&
		(raw.qualityOk === null || raw.qualityOk === undefined) &&
		(raw.verifyOk === null || raw.verifyOk === undefined) &&
		!str(raw.model) &&
		num(raw.inputTokens) === null &&
		num(raw.outputTokens) === null &&
		!str(raw.answerPreview)
	);
}

function canonicalHarnessName(raw: string): string {
	const s = raw.toLowerCase().trim();
	if (s === "svelka") return "nakata";
	return s;
}

/**
 * Normalize one cli-harness summary.json into uniform run records. Rows with no
 * harness/task identity or synthetic dry-run rows (durationMs=0, no model/tokens/output)
 * are skipped. The pass signal requires a clean run (ok === true, no error) and no failed
 * quality or verification check.
 */
export function importCliHarnessSummary(summary: unknown): BenchRunRecord[] {
	const parsed = summary as CliHarnessSummary;
	if (!parsed || parsed.dryRun === true || !Array.isArray(parsed.results)) return [];
	const suite = str(parsed.goal) ?? "cli-harness";
	const records: BenchRunRecord[] = [];
	for (const raw of parsed.results as CliHarnessResult[]) {
		const rawHarness = str(raw?.cli);
		const task = str(raw?.caseId);
		if (!rawHarness || !task) continue;
		if (isDryRunRow(raw)) continue;
		const harness = canonicalHarnessName(rawHarness);
		const quality = typeof raw.qualityOk === "boolean" ? raw.qualityOk : null;
		const verify = typeof raw.verifyOk === "boolean" ? raw.verifyOk : null;
		const pass =
			raw.ok === true &&
			!str(raw.error) &&
			(quality === null || quality === true) &&
			(verify === null || verify === true);
		records.push({
			harness,
			suite,
			task,
			model: str(raw.model) ?? extractModelFromCmd(raw.cmd),
			pass,
			costUsd: num(raw.costUsd),
			inputTokens: num(raw.inputTokens),
			outputTokens: num(raw.outputTokens),
			wallMs: num(raw.durationMs),
		});
	}
	return records;
}
