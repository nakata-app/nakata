// Findings database: in-memory store with JSON persistence (0600).
// Schema: redteam.findings v1.

import { readFileSync, writeFileSync } from "node:fs";
import type { NormalizedFinding } from "./types.ts";

export interface FindingsDocument {
	documentType: "redteam.findings";
	schemaVersion: "1.0";
	runId: string;
	savedAt: string;
	findings: NormalizedFinding[];
}

export class FindingsStore {
	private readonly findings = new Map<string, NormalizedFinding>();

	add(finding: NormalizedFinding): void {
		this.findings.set(finding.findingId, finding);
	}

	addMany(findings: NormalizedFinding[]): void {
		for (const finding of findings) this.add(finding);
	}

	confirmed(): NormalizedFinding[] {
		return [...this.findings.values()].filter((f) => f.confirmed);
	}

	all(): NormalizedFinding[] {
		return [...this.findings.values()];
	}

	get size(): number {
		return this.findings.size;
	}

	save(path: string, runId: string): void {
		const doc: FindingsDocument = {
			documentType: "redteam.findings",
			schemaVersion: "1.0",
			runId,
			savedAt: new Date().toISOString(),
			findings: this.all(),
		};
		writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
	}

	static load(path: string): FindingsStore {
		const doc = JSON.parse(readFileSync(path, "utf8")) as FindingsDocument;
		if (doc.documentType !== "redteam.findings") {
			throw new Error(`not a redteam findings document: ${path}`);
		}
		const store = new FindingsStore();
		store.addMany(doc.findings);
		return store;
	}
}
