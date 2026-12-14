import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import type { WorkerEvidence } from "./evidence.ts";

export type DiscoveryStatus =
	| "UNVERIFIED"
	| "SUPPORTED"
	| "CONTRADICTED"
	| "VERIFIED";

export interface DiscoveryRecord {
	id: string;
	fingerprint: string;
	sourceTaskId: number;
	sourceAgentId: string;
	claim: string;
	evidence: string[];
	uncertainty: string | null;
	status: DiscoveryStatus;
	lineage: string[];
	createdAt: number;
}

function cleanText(value: string, max = 4000): string {
	const trimmed = value
		.replace(/[\u0000-\u001F\u007F]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!trimmed) throw new Error("empty discovery text");
	return trimmed.slice(0, max);
}

function normalized(value: string): string {
	return value.toLowerCase().replace(/\s+/g, " ").replace(/[^a-z0-9:_./ -]/g, "").trim();
}

function fingerprint(claim: string): string {
	return createHash("sha256")
		.update(normalized(claim))
		.digest("hex");
}

function validAgentId(value: string): string {
	if (!/^[a-zA-Z0-9._:-]{1,160}$/.test(value)) throw new Error("invalid discovery agent id");
	return value;
}

export class DiscoveryBoard {
	#db: Database;
	constructor(
		readonly path: string,
		readonly limit = 64,
	) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 512) {
			throw new Error("invalid discovery limit");
		}
		const parent = dirname(path);
		assertNoSymlinkAncestors(parent, "swarm discovery board");
		if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
		assertNoSymlinkAncestors(path, "swarm discovery board");
		this.#db = new Database(path, { create: true });
		this.#db.exec([
			"PRAGMA busy_timeout=5000;",
			"PRAGMA journal_mode=WAL;",
			"PRAGMA synchronous=FULL;",
			"CREATE TABLE IF NOT EXISTS discoveries(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL UNIQUE,source_task_id INTEGER NOT NULL,source_agent_id TEXT NOT NULL,claim TEXT NOT NULL,evidence_json TEXT NOT NULL,uncertainty TEXT NULL,status TEXT NOT NULL,lineage_json TEXT NOT NULL,created_at INTEGER NOT NULL);",
			"CREATE INDEX IF NOT EXISTS discoveries_created ON discoveries(created_at,id);",
		].join("\n"));
	}

	close(): void {
		this.#db.close();
	}

	#row(row: Record<string, unknown>): DiscoveryRecord {
		return {
			id: String(row.id),
			fingerprint: String(row.fingerprint),
			sourceTaskId: Number(row.source_task_id),
			sourceAgentId: String(row.source_agent_id),
			claim: String(row.claim),
			evidence: JSON.parse(String(row.evidence_json)) as string[],
			uncertainty: row.uncertainty === null ? null : String(row.uncertainty),
			status: String(row.status) as DiscoveryStatus,
			lineage: JSON.parse(String(row.lineage_json)) as string[],
			createdAt: Number(row.created_at),
		};
	}

	appendEvidence(
		sourceTaskId: number,
		sourceAgentId: string,
		evidence: WorkerEvidence,
	): DiscoveryRecord[] {
		if (!Number.isInteger(sourceTaskId) || sourceTaskId < 1) {
			throw new Error("invalid discovery task id");
		}
		validAgentId(sourceAgentId);
		const added: DiscoveryRecord[] = [];
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			for (const item of evidence.claims.slice(0, 16)) {
				const claim = cleanText(item.claim, 3000);
				const refs = item.evidence.slice(0, 16).map((value) => cleanText(value, 1000));
				const fp = fingerprint(claim);
				const existing = this.#db.query(
					"SELECT * FROM discoveries WHERE fingerprint=?",
				).get(fp) as Record<string, unknown> | null;
				if (existing) {
					const row = this.#row(existing);
					const previousEvidence = new Set(row.evidence.map(normalized));
					const novelEvidence = refs.filter((value) => !previousEvidence.has(normalized(value)));
					const newAgent = !row.lineage.includes(sourceAgentId);
					const lineage = [...new Set([...row.lineage, sourceAgentId])].slice(0, 32);
					const mergedEvidence = [...new Set([...row.evidence, ...refs])].slice(0, 32);
					const status: DiscoveryStatus =
						newAgent && novelEvidence.length > 0 && row.status === "UNVERIFIED"
							? "SUPPORTED"
							: row.status;
					this.#db.query(
						"UPDATE discoveries SET evidence_json=?,lineage_json=?,status=? WHERE id=?",
					).run(JSON.stringify(mergedEvidence), JSON.stringify(lineage), status, row.id);
					continue;
				}
				const id = randomUUID();
				const uncertainty = item.uncertainty ? cleanText(item.uncertainty, 1000) : null;
				this.#db.query(
					"INSERT INTO discoveries(id,fingerprint,source_task_id,source_agent_id,claim,evidence_json,uncertainty,status,lineage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
				).run(
					id,
					fp,
					sourceTaskId,
					sourceAgentId,
					claim,
					JSON.stringify(refs),
					uncertainty,
					"UNVERIFIED",
					JSON.stringify([sourceAgentId]),
					Date.now(),
				);
				added.push({
					id,
					fingerprint: fp,
					sourceTaskId,
					sourceAgentId,
					claim,
					evidence: refs,
					uncertainty,
					status: "UNVERIFIED",
					lineage: [sourceAgentId],
					createdAt: Date.now(),
				});
			}
			const excess = (this.#db.query("SELECT COUNT(*) count FROM discoveries").get() as { count: number }).count - this.limit;
			if (excess > 0) {
				this.#db.query(
					"DELETE FROM discoveries WHERE id IN (SELECT id FROM discoveries ORDER BY created_at,id LIMIT ?)",
				).run(excess);
			}
			this.#db.exec("COMMIT");
			return added;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	mark(id: string, status: DiscoveryStatus): void {
		if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("invalid discovery id");
		if (!["UNVERIFIED", "SUPPORTED", "CONTRADICTED", "VERIFIED"].includes(status)) {
			throw new Error("invalid discovery status");
		}
		const result = this.#db.query(
			"UPDATE discoveries SET status=? WHERE id=?",
		).run(status, id);
		if (result.changes !== 1) throw new Error("discovery not found");
	}

	stats(): {
		total: number;
		supported: number;
		verified: number;
		contradicted: number;
	} {
		const rows = this.#db.query(
			"SELECT status,COUNT(*) count FROM discoveries GROUP BY status",
		).all() as Array<{ status: DiscoveryStatus; count: number }>;
		const counts = new Map(rows.map((row) => [row.status, row.count]));
		return {
			total: rows.reduce((sum, row) => sum + row.count, 0),
			supported: counts.get("SUPPORTED") ?? 0,
			verified: counts.get("VERIFIED") ?? 0,
			contradicted: counts.get("CONTRADICTED") ?? 0,
		};
	}

}

export function discoveryContext(path: string, limit = 12): string {
	if (!existsSync(path)) return "";
	if (!Number.isInteger(limit) || limit < 1 || limit > 64) return "";
	assertNoSymlinkAncestors(path, "swarm discovery board");
	const db = new Database(path, { readonly: true });
	try {
		const rows = db.query(
			"SELECT claim,evidence_json,status,lineage_json FROM discoveries ORDER BY created_at DESC,id DESC LIMIT ?",
		).all(limit) as Array<{
			claim: string;
			evidence_json: string;
			status: DiscoveryStatus;
			lineage_json: string;
		}>;
		if (rows.length === 0) return "";
		return rows.reverse().map((row) => {
			const evidence = (JSON.parse(row.evidence_json) as string[]).slice(0, 4).join(" | ");
			const lineage = (JSON.parse(row.lineage_json) as string[]).length;
			return `[${row.status}] ${row.claim} :: evidence=${evidence || "none"} :: lineage=${lineage}`;
		}).join("\n");
	} finally {
		db.close();
	}
}
