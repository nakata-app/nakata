import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/**
 * Tribunal — separation-of-powers orchestration.
 *
 * The failure this exists to stop: workers self-report success, tests get weakened
 * or leaked, and the "R1.0" gate goes green on a lie. So no role may both act and
 * judge, and the judge never reads the actor's prose: only hashes, gate output and
 * an adversarial objection list.
 */

export type TribunalEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";
export type TribunalRole = "brain" | "worker" | "debater" | "controller";

export interface RoleSpec {
	role: TribunalRole;
	model: string;
	effort: TribunalEffort;
}

export interface TribunalConfig {
	roles: RoleSpec[];
	/** Paths the worker must not touch (tests, holdout fixtures, gate scripts). */
	protectedPaths: string[];
	/** Shell command that runs the real gate. Executed by the controller, never by the worker. */
	gateCommand: string;
}

/** What the worker is allowed to say. Prose is never evidence. */
export interface WorkerClaim {
	summary: string;
	filesChanged: string[];
	evidence: Array<{ kind: "gate" | "holdout" | "diff"; ref: string }>;
}

export interface GateRun {
	id: string;
	exitCode: number;
	output: string;
	/** Protected-path hashes observed by the controller while the gate ran. */
	protectedHashes: Record<string, string>;
}

export interface Objection {
	claim: string;
	severity: "blocker" | "note";
	/** Evidence refs the objection relies on. A blocker without evidence is discarded. */
	evidenceRefs: string[];
	refutedBy?: string;
}

export type VerdictCode =
	| "ACCEPTED"
	| "REJECTED_ROLE_COLLISION"
	| "REJECTED_TAMPERED"
	| "REJECTED_NO_EVIDENCE"
	| "REJECTED_GATE"
	| "REJECTED_HOLDOUT"
	| "REJECTED_OBJECTION";

export interface Verdict {
	code: VerdictCode;
	reason: string;
	blockers: Objection[];
}

export interface TribunalDeps {
	hashFile: (path: string) => Promise<string>;
	runGate: (cmd: string) => Promise<GateRun>;
	executeWorker: () => Promise<WorkerClaim>;
	debate: (claim: WorkerClaim, gate: GateRun) => Promise<Objection[]>;
	/** Optional hidden tests the worker never sees; a failure here overrides a green gate. */
	runHoldout?: () => Promise<GateRun>;
	/** Optional independent artifact check (git status, file existence). */
	verifyArtifacts?: (claim: WorkerClaim) => Promise<Objection[]>;
}

export interface TribunalResult extends Verdict {
	claim: WorkerClaim;
	gate: GateRun;
}

export const ROLE_POLICY: Record<TribunalRole, { minEffort: TribunalEffort; exclusive: true }> = {
	brain: { minEffort: "max", exclusive: true },
	controller: { minEffort: "xhigh", exclusive: true },
	debater: { minEffort: "high", exclusive: true },
	worker: { minEffort: "medium", exclusive: true },
};

const EFFORT_ORDER: TribunalEffort[] = ["low", "medium", "high", "xhigh", "max", "ultracode"];

// Bounds apply at the untrusted runtime boundary, not just the TypeScript types.
export const MAX_TRIBUNAL_MESSAGE_BYTES = 1024 * 1024;
export const MAX_TRIBUNAL_LINE_BYTES = 16 * 1024;
export const MAX_TRIBUNAL_ITEMS = 256;
const MAX_FIELD_BYTES = 4096;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function invalid(): never {
	throw new Error("invalid or oversized tribunal input");
}

function record(value: unknown, keys?: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) invalid();
	const entries = Reflect.ownKeys(value);
	if (entries.length > MAX_TRIBUNAL_ITEMS) invalid();
	for (const key of entries) {
		if (typeof key !== "string" || FORBIDDEN_KEYS.has(key) || (keys && !keys.includes(key))) invalid();
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid();
	}
	return value as Record<string, unknown>;
}

function boundedText(value: unknown, max = MAX_FIELD_BYTES, multiline = false, empty = false): string {
	if (typeof value !== "string" || value.length > max || Buffer.byteLength(value) > max) invalid();
	if (multiline) {
		// Only horizontal tab, LF and CRLF are valid protocol whitespace.
		if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value) || /\r(?!\n)/.test(value)) invalid();
	} else if (/[\x00-\x1f\x7f-\x9f]/.test(value)) invalid();
	if (!empty && (!value.trim() || FORBIDDEN_KEYS.has(value.trim()))) invalid();
	return value;
}

function array(value: unknown): unknown[] {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_TRIBUNAL_ITEMS) invalid();
	// Reject holes, custom properties and accessors before iterating.
	if (Reflect.ownKeys(value).length !== value.length + 1) invalid();
	for (let i = 0; i < value.length; i++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
		if (!descriptor || !("value" in descriptor)) invalid();
	}
	return value;
}

function unique<T>(values: T[]): T[] {
	if (new Set(values).size !== values.length) invalid();
	return values;
}

function boundedList(value: unknown, budget = { bytes: MAX_TRIBUNAL_MESSAGE_BYTES }): string[] {
	return unique(array(value).map((item) => {
		const text = boundedText(item);
		budget.bytes -= Buffer.byteLength(text) + 8;
		if (budget.bytes < 0) invalid();
		return text;
	}));
}

function validateClaim(value: unknown): WorkerClaim {
	const raw = record(value, ["summary", "filesChanged", "evidence"]);
	const filesChanged = boundedList(raw.filesChanged);
	const evidence = array(raw.evidence).map((item): WorkerClaim["evidence"][number] => {
		const entry = record(item, ["kind", "ref"]);
		if (entry.kind !== "gate" && entry.kind !== "holdout" && entry.kind !== "diff") invalid();
		return { kind: entry.kind, ref: boundedText(entry.ref) };
	});
	unique(evidence.map((entry) => JSON.stringify([entry.kind, entry.ref])));
	const result = { summary: boundedText(raw.summary, MAX_FIELD_BYTES, true, true), filesChanged, evidence };
	if (Buffer.byteLength(JSON.stringify(result)) > MAX_TRIBUNAL_MESSAGE_BYTES) invalid();
	return result;
}

function validateHashes(value: unknown): Record<string, string> {
	const raw = record(value);
	const entries = Object.entries(raw).map(([path, hash]) => [boundedText(path), boundedText(hash, 256)] as const);
	return Object.fromEntries(entries);
}

function validateGate(value: unknown): GateRun {
	const raw = record(value, ["id", "exitCode", "output", "protectedHashes"]);
	if (typeof raw.exitCode !== "number" || !Number.isSafeInteger(raw.exitCode) || raw.exitCode < 0 || raw.exitCode > 255) invalid();
	return {
		id: boundedText(raw.id, 256),
		exitCode: raw.exitCode,
		output: boundedText(raw.output, MAX_TRIBUNAL_MESSAGE_BYTES, true, true),
		protectedHashes: validateHashes(raw.protectedHashes),
	};
}

function validateObjections(value: unknown): Objection[] {
	const budget = { bytes: MAX_TRIBUNAL_MESSAGE_BYTES };
	const objections = array(value).map((item): Objection => {
		const raw = record(item, ["claim", "severity", "evidenceRefs", "refutedBy"]);
		if (raw.severity !== "blocker" && raw.severity !== "note") invalid();
		const result: Objection = {
			claim: boundedText(raw.claim),
			severity: raw.severity,
			evidenceRefs: boundedList(raw.evidenceRefs, budget),
		};
		if (raw.refutedBy !== undefined) result.refutedBy = boundedText(raw.refutedBy);
		budget.bytes -= Buffer.byteLength(result.claim) + Buffer.byteLength(result.refutedBy ?? "") + 64;
		if (budget.bytes < 0) invalid();
		return result;
	});
	// Identical or conflicting verdicts about the same claim are ambiguous.
	unique(objections.map((o) => o.claim.trim().replace(/\s+/g, " ").toLowerCase()));
	if (Buffer.byteLength(JSON.stringify(objections)) > MAX_TRIBUNAL_MESSAGE_BYTES) invalid();
	return objections;
}

/** Exact line protocol: malformed, conflicting or duplicate replies are errors,
 * never an empty objection list. Only a standalone sentinel means no objections. */
export function parseObjections(value: string): Objection[] {
	const text = boundedText(value, MAX_TRIBUNAL_MESSAGE_BYTES, true);
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.length > MAX_TRIBUNAL_ITEMS + 1) invalid();
	if (lines.at(-1) === "") lines.pop();
	if (lines.length === 1 && lines[0] === "NO_OBJECTIONS") return [];
	if (lines.length === 0 || lines.length > MAX_TRIBUNAL_ITEMS) invalid();
	const objections = lines.map((line): Objection => {
		boundedText(line, MAX_TRIBUNAL_LINE_BYTES);
		const match = /^(BLOCKER|NOTE): ([^|]+) \| refs: ?([^|]*)$/.exec(line);
		if (!match) invalid();
		const severity = match[1] === "BLOCKER" ? "blocker" : "note";
		const claim = boundedText(match[2]?.trim());
		const refsText = match[3]?.trim() ?? "";
		const evidenceRefs = refsText ? refsText.split(",").map((ref) => boundedText(ref.trim())) : [];
		if (severity === "blocker" && evidenceRefs.length === 0) invalid();
		return { claim, severity, evidenceRefs };
	});
	return validateObjections(objections);
}

export function effortAtLeast(actual: TribunalEffort, min: TribunalEffort): boolean {
	const actualRank = EFFORT_ORDER.indexOf(actual);
	const minRank = EFFORT_ORDER.indexOf(min);
	return minRank >= 0 && actualRank >= minRank;
}

/** Brain plans, controller judges: they may not be the same model. */
export function checkSeparation(roles: RoleSpec[]): Verdict | null {
	try {
		if (array(roles).length !== 4) invalid();
		for (const item of roles) {
			const spec = record(item, ["role", "model", "effort"]);
			if (typeof spec.role !== "string" || !Object.hasOwn(ROLE_POLICY, spec.role)) invalid();
			const model = boundedText(spec.model, 256);
			if (model.trim() !== model) invalid();
			if (!EFFORT_ORDER.includes(spec.effort as TribunalEffort)) invalid();
		}
	} catch {
		return { code: "REJECTED_ROLE_COLLISION", reason: "invalid roles", blockers: [] };
	}
	const byRole = new Map<TribunalRole, RoleSpec>();
	for (const spec of roles) {
		if (byRole.has(spec.role)) {
			return { code: "REJECTED_ROLE_COLLISION", reason: `duplicate role ${spec.role}`, blockers: [] };
		}
		byRole.set(spec.role, spec);
	}
	for (const role of ["brain", "controller", "debater", "worker"] as TribunalRole[]) {
		const spec = byRole.get(role);
		if (!spec) return { code: "REJECTED_ROLE_COLLISION", reason: `missing role ${role}`, blockers: [] };
		if (!effortAtLeast(spec.effort, ROLE_POLICY[role].minEffort)) {
			return {
				code: "REJECTED_ROLE_COLLISION",
				reason: `${role} effort ${spec.effort} below required ${ROLE_POLICY[role].minEffort}`,
				blockers: [],
			};
		}
	}
	const brain = byRole.get("brain")!;
	const controller = byRole.get("controller")!;
	const worker = byRole.get("worker")!;
	if (brain.model.toLowerCase() === controller.model.toLowerCase()) {
		return { code: "REJECTED_ROLE_COLLISION", reason: "brain and controller share a model", blockers: [] };
	}
	if (worker.model.toLowerCase() === controller.model.toLowerCase()) {
		return { code: "REJECTED_ROLE_COLLISION", reason: "worker and controller share a model", blockers: [] };
	}
	return null;
}

async function snapshot(protectedPaths: string[], hashFile: TribunalDeps["hashFile"]) {
	const hashes: Record<string, string> = Object.create(null);
	for (const path of protectedPaths) {
		try {
			hashes[path] = boundedText(await hashFile(path), 256);
		} catch {
			hashes[path] = "MISSING";
		}
	}
	return hashes;
}

export function auditProtectedPaths(
	before: Record<string, string>,
	after: Record<string, string>,
): Objection[] {
	before = validateHashes(before);
	after = validateHashes(after);
	const objections: Objection[] = [];
	for (const [path, hash] of Object.entries(before)) {
		const now = Object.hasOwn(after, path) ? after[path]! : "REMOVED";
		if (now !== hash || hash === "MISSING" || now === "MISSING") {
			objections.push({
				claim: `protected path ${path} changed during the run (${hash.slice(0, 8)} -> ${now.slice(0, 8)})`,
				severity: "blocker",
				evidenceRefs: [`tamper:${path}`],
			});
		}
	}
	for (const path of Object.keys(after)) {
		if (!Object.hasOwn(before, path)) {
			objections.push({
				claim: `protected path ${path} appeared during the run`,
				severity: "blocker",
				evidenceRefs: [`tamper:${path}`],
			});
		}
	}
	return objections;
}

/** A claim counts only if it carries a gate/holdout ref that actually exists in the run. */
export function findClaimDefects(claim: WorkerClaim, gate: GateRun): Objection[] {
	claim = validateClaim(claim);
	gate = validateGate(gate);
	const defects: Objection[] = [];
	const refs = new Set(claim.evidence.map((e) => e.ref));
	const gateRefs = new Set([gate.id, `gate:${gate.id}`]);
	const hasGateEvidence = claim.evidence.some((e) => e.kind === "gate" && gateRefs.has(e.ref));
	// A worker-supplied holdout ref alone is not independent evidence.
	const hasArtifacts = claim.filesChanged.some((path) => path.trim().length > 0);
	if (!hasGateEvidence && !hasArtifacts) {
		defects.push({
			claim: "completion claimed with no changed artifacts and no gate/holdout evidence",
			severity: "blocker",
			evidenceRefs: [],
		});
	}
	for (const ref of refs) {
		if ((ref.startsWith("gate:") || claim.evidence.some((e) => e.kind === "gate" && e.ref === ref)) && !gateRefs.has(ref)) {
			defects.push({
				claim: `claim cites unknown gate run ${ref}`,
				severity: "blocker",
				evidenceRefs: [ref],
			});
		}
	}
	return defects;
}

export async function runTribunal(
	config: TribunalConfig,
	deps: TribunalDeps,
): Promise<TribunalResult> {
	let claim: WorkerClaim = { summary: "", filesChanged: [], evidence: [] };
	let gate: GateRun = { id: "not-run", exitCode: 1, output: "", protectedHashes: {} };
	const reject = (code: VerdictCode, reason: string): TribunalResult => ({ code, reason, blockers: [], claim, gate });
	let stage: VerdictCode = "REJECTED_ROLE_COLLISION";
	try {
		record(config, ["roles", "protectedPaths", "gateCommand"]);
		const separation = checkSeparation(config.roles);
		if (separation) return { ...separation, claim, gate };
		stage = "REJECTED_TAMPERED";
		const paths = boundedList(config.protectedPaths);
		const command = boundedText(config.gateCommand);
		const before = await snapshot(paths, deps.hashFile);
		if (Object.values(before).includes("MISSING")) return reject(stage, "protected path could not be verified");
		stage = "REJECTED_NO_EVIDENCE";
		claim = validateClaim(await deps.executeWorker());
		stage = "REJECTED_GATE";
		gate = validateGate(await deps.runGate(command));
		stage = "REJECTED_TAMPERED";
		const blocked = { claim, gate };

		const tamper = auditProtectedPaths(before, gate.protectedHashes);
		if (tamper.length > 0) {
			return {
				code: "REJECTED_TAMPERED",
				reason: tamper.map((o) => o.claim).join("; "),
				blockers: tamper,
				...blocked,
			};
		}

		stage = "REJECTED_NO_EVIDENCE";
		const claimDefects = findClaimDefects(claim, gate);
		if (claimDefects.length > 0) {
			return {
				code: "REJECTED_NO_EVIDENCE",
				reason: claimDefects.map((o) => o.claim).join("; "),
				blockers: claimDefects,
				...blocked,
			};
		}

		if (deps.verifyArtifacts) {
			const artifactObjections = validateObjections(await deps.verifyArtifacts(structuredClone(claim))).filter((o) => o.severity === "blocker");
			if (artifactObjections.length > 0) {
				return {
					code: "REJECTED_NO_EVIDENCE",
					reason: artifactObjections.map((o) => o.claim).join("; "),
					blockers: artifactObjections,
					...blocked,
				};
			}
		}

		if (gate.exitCode !== 0) {
			return {
				code: "REJECTED_GATE",
				reason: `gate exited ${gate.exitCode}`,
				blockers: [],
				...blocked,
			};
		}

		if (deps.runHoldout) {
			stage = "REJECTED_HOLDOUT";
			const holdout = validateGate(await deps.runHoldout());
			if (holdout.exitCode !== 0) {
				const blocker: Objection = {
					claim: `hidden holdout tests failed (exit ${holdout.exitCode})`,
					severity: "blocker",
					evidenceRefs: [`holdout:${holdout.id}`],
				};
				return {
					code: "REJECTED_HOLDOUT",
					reason: `holdout exited ${holdout.exitCode}: ${holdout.output.slice(-400)}`,
					blockers: [blocker],
					...blocked,
				};
			}
		}

		stage = "REJECTED_OBJECTION";
		const objections = validateObjections(await deps.debate(structuredClone(claim), structuredClone(gate)));
		const unrefuted = objections.filter((o) => o.severity === "blocker" && !o.refutedBy);
		if (unrefuted.length > 0) {
			return {
				code: "REJECTED_OBJECTION",
				reason: unrefuted.map((o) => o.claim).join("; "),
				blockers: unrefuted,
				...blocked,
			};
		}

		stage = "REJECTED_TAMPERED";
		const lateTamper = auditProtectedPaths(before, await snapshot(paths, deps.hashFile));
		if (lateTamper.length) return { code: stage, reason: "protected paths changed after gate", blockers: lateTamper, ...blocked };
		return { code: "ACCEPTED", reason: "gate green, protected paths intact, claim evidenced", blockers: [], ...blocked };
	} catch {
		return reject(stage, "invalid tribunal input or failed adjudication dependency");
	}
}

export async function hashFileSha256(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}
