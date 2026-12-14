import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDirLock } from "../utils/dir-lock.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import type { OrganizationOutcome } from "./organization-policy.ts";

const MAX_ROWS = 500;

function paths(cwd: string) {
	const root = join(cwd, ".svelka", "swarm");
	return {
		root,
		file: join(root, "organization-history.jsonl"),
		lock: join(root, ".organization-history.lock"),
	};
}

const TOPOLOGIES = new Set([
	"direct",
	"parallel-discovery",
	"challenge-repair",
	"research-synthesis",
]);

function valid(row: unknown): row is OrganizationOutcome {
	if (!row || typeof row !== "object" || Array.isArray(row)) return false;
	const value = row as Partial<OrganizationOutcome>;
	return (
		typeof value.topology === "string" &&
		TOPOLOGIES.has(value.topology) &&
		typeof value.taskClass === "string" &&
		value.taskClass.length > 0 &&
		value.taskClass.length <= 128 &&
		typeof value.success === "boolean" &&
		typeof value.cost === "number" &&
		Number.isFinite(value.cost) &&
		value.cost >= 0 &&
		(value.participants === undefined ||
			(Number.isInteger(value.participants) && value.participants >= 1 && value.participants <= 1000)) &&
		(value.taskCount === undefined ||
			(Number.isInteger(value.taskCount) && value.taskCount >= 1 && value.taskCount <= 10000)) &&
		(value.communicationMode === undefined || ["single", "independent", "communicating", "structured"].includes(value.communicationMode)) &&
		(value.discoveries === undefined || (Number.isInteger(value.discoveries) && value.discoveries >= 0 && value.discoveries <= 10000)) &&
		(value.novelContributions === undefined || (Number.isInteger(value.novelContributions) && value.novelContributions >= 0 && value.novelContributions <= 10000)) &&
		(value.communicationCostMs === undefined ||
			(typeof value.communicationCostMs === "number" && Number.isFinite(value.communicationCostMs) && value.communicationCostMs >= 0 && value.communicationCostMs <= 86_400_000)) &&
		typeof value.recognition === "boolean" &&
		typeof value.verification === "boolean"
	);
}

export function readOrganizationHistory(cwd: string): OrganizationOutcome[] {
	const store = paths(cwd);
	if (!existsSync(store.file)) return [];
	assertNoSymlinkAncestors(store.file, "swarm organization history");
	const raw = readFileSync(store.file, "utf8").trim();
	if (!raw) return [];
	const rows: OrganizationOutcome[] = [];
	for (const line of raw.split("\n").slice(-MAX_ROWS)) {
		try {
			const parsed: unknown = JSON.parse(line);
			if (valid(parsed)) {
				const current = (parsed as OrganizationOutcome & { evidenceVersion?: unknown }).evidenceVersion === 2;
				// Old producers treated worker self-reports as independent checks.
				// Preserve those observations, but never reuse their claimed authority.
				const { topology, taskClass, success, cost, participants, taskCount, recognition, verification,
					communicationMode, discoveries, novelContributions, communicationCostMs } = parsed;
				rows.push({ topology, taskClass, success, cost,
					...(participants === undefined ? {} : { participants }),
					...(taskCount === undefined ? {} : { taskCount }),
					...(communicationMode === undefined ? {} : { communicationMode }),
					...(discoveries === undefined ? {} : { discoveries }),
					...(novelContributions === undefined ? {} : { novelContributions }),
					...(communicationCostMs === undefined ? {} : { communicationCostMs }),
					recognition: current && recognition, verification: current && verification });
			}
		} catch {
			// Advisory history fails soft; malformed rows never gain authority.
		}
	}
	return rows;
}

export function appendOrganizationOutcome(
	cwd: string,
	outcome: OrganizationOutcome,
): void {
	if (!valid(outcome)) throw new Error("invalid organization outcome");
	const store = paths(cwd);
	assertNoSymlinkAncestors(store.root, "swarm organization history");
	mkdirSync(store.root, { recursive: true, mode: 0o700 });
	assertNoSymlinkAncestors(store.root, "swarm organization history");
	withDirLock(store.lock, () => {
		assertNoSymlinkAncestors(store.file, "swarm organization history");
		const fd = openSync(store.file, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
		let rows: string[];
		try {
			if (!fstatSync(fd).isFile()) throw new Error("organization history must be a regular file");
			rows = readFileSync(fd, "utf8").trim().split("\n").filter(Boolean);
			const encoded = JSON.stringify({ ...outcome, evidenceVersion: 2 });
			appendFileSync(fd, encoded + "\n");
			rows.push(encoded);
		} finally {
			closeSync(fd);
		}
		if (rows.length > MAX_ROWS * 2) {
			const compacted = rows.slice(-MAX_ROWS).join("\n") + "\n";
			const temporary = store.file + `.tmp-${process.pid}-${randomUUID()}`;
			try {
				writeFileSync(temporary, compacted, { flag: "wx", mode: 0o600 });
				renameSync(temporary, store.file);
			} finally {
				rmSync(temporary, { force: true });
			}
		}
	});
}
