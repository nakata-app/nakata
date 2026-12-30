// Svelka Proof Chain, pure hash & verify functions.
// No side effects, no filesystem, fully testable.

import { createHash, randomBytes } from "node:crypto";
import type { CommitReceipt, ToolOp } from "./types.ts";
import { DOMAIN, GENESIS_HASH, GENESIS_PREV } from "./types.ts";
import type { Anchor } from "./anchor.ts";
import { bindProofSigner, verifyProofSignature } from "./signing.ts";

function blake3Hex(input: string | Uint8Array): string {
	try {
		return createHash("blake3").update(input).digest("hex");
	} catch {
		return createHash("sha256").update(input).digest("hex");
	}
}

function randomHex(bytes: number): string {
	return randomBytes(bytes).toString("hex");
}

function seqStr(seq: number): string {
	return seq.toString().padStart(6, "0");
}

export function hashToolOps(ops: ToolOp[]): string {
	if (ops.length === 0) return blake3Hex(GENESIS_HASH);
	return blake3Hex(
		ops
			.map((o) =>
				[o.tool, o.inputHash, o.seed !== undefined ? `seed=${o.seed}` : ""]
					.filter(Boolean)
					.join(":"),
			)
			.join("\n"),
	);
}

export function hashDiff(diff: string | Uint8Array): string {
	return blake3Hex(diff.length ? diff : GENESIS_HASH);
}

function byModelStr(byModel: Record<string, number> | undefined): string {
	// Legacy receipts (written before the byModel field, seq 0-1) yield
	// undefined; an empty summary instead of a crash keeps the verification
	// result honest.
	if (!byModel) return "";
	return Object.keys(byModel)
		.sort()
		.map((m) => `${m}=${byModel[m]}`)
		.join(",");
}

type ReceiptPayload = Omit<
	CommitReceipt,
	"hash" | "signature" | "signerPublicKey" | "signerKeyId"
>;

function legacyReceiptHash(r: ReceiptPayload): string {
	return blake3Hex(
		[
			DOMAIN,
			r.prevProofHash,
			r.seq.toString(),
			r.commitHash,
			r.diffHash,
			r.toolOpsHash,
			`w=${r.toolOps.write},e=${r.toolOps.edit},b=${r.toolOps.bash.join("|")}`,
			...(r.toolOps.byModel !== undefined
				? [`byModel=${byModelStr(r.toolOps.byModel)}`]
				: []),
			r.provenance.model,
			r.provenance.userPromptHash,
			...(r.provenance.seed !== undefined ? [`seed=${r.provenance.seed}`] : []),
			...(r.provenance.commitments?.length
				? [`commitments=${r.provenance.commitments.join("|")}`]
				: []),
			r.timestamp.toString(),
			r.nonce,
		].join(":"),
	);
}

function receiptPayloadHash(receipt: ReceiptPayload): string {
	if (receipt.hashVersion === undefined) return legacyReceiptHash(receipt);
	const json = JSON.stringify(receipt, (_key, value: unknown) => {
		if (!isObject(value)) return value;
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, value[key]]),
		);
	});
	return createHash("sha256")
		.update("svelka-pc-v2\0")
		.update(json)
		.digest("hex");
}

export function createCommitReceipt(params: {
	seq: number;
	commitHash: string;
	prevCommitHash: string;
	prevProofHash: string;
	diff: string | Uint8Array;
	ops: ToolOp[];
	sessionId: string;
	model: string;
	provider?: string;
	userPrompt: string;
	seed?: number;
	commitments?: string[];
}): CommitReceipt {
	const diffHash = hashDiff(params.diff);
	const toolOpsHash = hashToolOps(params.ops);
	const nonce = randomHex(16);
	const timestamp = Date.now();
	const count = countOps(params.ops);
	const userPromptHash = blake3Hex(params.userPrompt);

	const receipt = {
		hashVersion: 2 as const,
		seq: params.seq,
		commitHash: params.commitHash,
		prevCommitHash: params.prevCommitHash,
		prevProofHash: params.prevProofHash,
		diffHash,
		toolOpsHash,
		toolOps: {
			write: count.write,
			edit: count.edit,
			bash: count.commands,
			byModel: count.byModel,
		},
		provenance: {
			model: params.model,
			provider: params.provider,
			userPromptHash,
			...(params.seed !== undefined ? { seed: params.seed } : {}),
			...(params.commitments?.length
				? { commitments: params.commitments }
				: {}),
		},
		nonce,
		timestamp,
		sessionId: params.sessionId,
	};

	return { ...receipt, hash: receiptPayloadHash(receipt) };
}

function countOps(ops: ToolOp[]): {
	write: number;
	edit: number;
	commands: string[];
	byModel: Record<string, number>;
} {
	let write = 0;
	let edit = 0;
	const commands: string[] = [];
	const byModel: Record<string, number> = Object.create(null);
	for (const op of ops) {
		if (op.tool === "Write" || op.tool === "MultiEdit") write++;
		else if (op.tool === "Edit" || op.tool === "NotebookEdit") edit++;
		else if (op.tool === "Bash" && op.command) {
			commands.push(op.command.slice(0, 200));
		}
		const model = op.model ?? "unknown";
		byModel[model] = (byModel[model] ?? 0) + 1;
	}
	return { write, edit, commands, byModel };
}

export function createGenesis(
	sessionId: string,
	model: string = "",
	provider?: string,
): CommitReceipt {
	const nonce = randomHex(16);
	const receipt = {
		hashVersion: 2 as const,
		seq: 0,
		commitHash: GENESIS_HASH,
		prevCommitHash: "",
		prevProofHash: GENESIS_PREV,
		diffHash: blake3Hex(GENESIS_HASH),
		toolOpsHash: blake3Hex(GENESIS_HASH),
		toolOps: { write: 0, edit: 0, bash: [], byModel: {} },
		provenance: { model, provider, userPromptHash: blake3Hex(GENESIS_HASH) },
		nonce,
		timestamp: Date.now(),
		sessionId,
	};
	return { ...receipt, hash: receiptPayloadHash(receipt) };
}

export function receiptLabel(r: CommitReceipt): string {
	const parts: string[] = [];
	if (r.toolOps.write > 0) parts.push(`${r.toolOps.write} Write`);
	if (r.toolOps.edit > 0) parts.push(`${r.toolOps.edit} Edit`);
	if (r.toolOps.bash.length > 0) parts.push(r.toolOps.bash.join(", "));
	const ops = parts.length > 0 ? `, ${parts.join(", ")}` : "";
	const byModel = r.toolOps.byModel ?? {};
	const models = Object.keys(byModel);
	// >1 distinct model in this batch (e.g. a mid-session /model switch) → show the
	// per-model split; otherwise fall back to the single commit-time provenance model.
	const model =
		models.length > 1
			? ` · ${models.map((m) => `${m}:${byModel[m]}`).join(", ")}`
			: r.provenance?.model
				? ` · ${r.provenance.model}`
				: "";
	return `[proof #${seqStr(r.seq)}] ✓ ${r.commitHash.slice(0, 7)}${ops}${model}`;
}

// ── Verification ──────────────────────────────────────────────────────────────

export type VerifyReason =
	| "empty_chain"
	| "malformed_receipt"
	| "invalid_sequence"
	| "broken_link"
	| "invalid_genesis"
	| "unsupported_hash_version"
	| "hash_version_downgrade"
	| "hash_mismatch"
	| "partial_signature"
	| "signer_mismatch"
	| "invalid_signature"
	| "unsigned_receipt"
	| "anchor_mismatch";

export interface VerifyResult {
	valid: boolean;
	total: number;
	failAt?: number;
	expected?: string;
	got?: string;
	brokenIndex?: number;
	reason?: VerifyReason;
	verifiedCount: number;
	/** Last successfully verified hash, or the genesis predecessor before any receipt. */
	headHash: string;
}

export interface VerifyOptions {
	expectedSignerKeyId?: string;
	/** Trusted expected head supplied independently of the receipt list. */
	anchor?: Anchor | string;
	/** Persisted v2 receipts must be signed, even with an unsigned legacy prefix. */
	requireSignedV2?: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

function isCount(value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isReceiptPayload(value: unknown): value is CommitReceipt {
	if (!isObject(value)) return false;
	const { toolOps, provenance } = value;
	return (
		[
			"commitHash",
			"prevCommitHash",
			"prevProofHash",
			"diffHash",
			"toolOpsHash",
			"hash",
			"nonce",
			"sessionId",
		].every((key) => typeof value[key] === "string") &&
		isCount(value.timestamp) &&
		isObject(toolOps) &&
		isCount(toolOps.write) &&
		isCount(toolOps.edit) &&
		isStringArray(toolOps.bash) &&
		(toolOps.byModel === undefined
			? value.hashVersion === undefined
			: isObject(toolOps.byModel) &&
				Object.values(toolOps.byModel).every(isCount)) &&
		isObject(provenance) &&
		typeof provenance.model === "string" &&
		typeof provenance.userPromptHash === "string" &&
		(provenance.provider === undefined ||
			typeof provenance.provider === "string") &&
		(provenance.reasoningHash === undefined ||
			typeof provenance.reasoningHash === "string") &&
		(provenance.seed === undefined || Number.isInteger(provenance.seed)) &&
		(provenance.commitments === undefined ||
			isStringArray(provenance.commitments))
	);
}

export function verifyChain(
	receipts: CommitReceipt[],
	signerOrOptions?: string | VerifyOptions,
	expectedAnchor?: Anchor | string,
): VerifyResult {
	const options =
		typeof signerOrOptions === "string"
			? { expectedSignerKeyId: signerOrOptions }
			: signerOrOptions;
	const anchor = expectedAnchor ?? options?.anchor;
	const total = receipts.length;
	let verifiedCount = 0;
	let headHash = GENESIS_PREV;
	const fail = (
		reason: VerifyReason,
		expected: string,
		got: string,
	): VerifyResult => ({
		valid: false,
		total,
		failAt: verifiedCount,
		brokenIndex: verifiedCount,
		reason,
		verifiedCount,
		headHash,
		expected,
		got,
	});

	if (total === 0)
		return fail("empty_chain", "at least 1 receipt", "empty chain");

	let chainSignerKeyId: string | undefined;
	let sawV2 = false;
	for (const receipt of receipts) {
		if (!isReceiptPayload(receipt)) {
			return fail(
				"malformed_receipt",
				"receipt payload",
				"invalid receipt schema",
			);
		}
		const { hash, signature, signerPublicKey, signerKeyId, ...payload } =
			receipt;
		if (receipt.seq !== verifiedCount) {
			return fail(
				"invalid_sequence",
				String(verifiedCount),
				String(receipt.seq),
			);
		}
		if (receipt.prevProofHash !== headHash) {
			return fail("broken_link", headHash, receipt.prevProofHash);
		}
		if (verifiedCount === 0 && receipt.commitHash !== GENESIS_HASH) {
			return fail("invalid_genesis", GENESIS_HASH, receipt.commitHash);
		}
		if (receipt.hashVersion !== undefined && receipt.hashVersion !== 2) {
			return fail(
				"unsupported_hash_version",
				"legacy or 2",
				String(receipt.hashVersion),
			);
		}
		if (sawV2 && receipt.hashVersion !== 2) {
			return fail("hash_version_downgrade", "2", "legacy");
		}
		sawV2 ||= receipt.hashVersion === 2;

		const signed =
			signature !== undefined ||
			signerPublicKey !== undefined ||
			signerKeyId !== undefined;
		if (signed) {
			if (
				typeof signature !== "string" ||
				!signature ||
				typeof signerPublicKey !== "string" ||
				!signerPublicKey ||
				typeof signerKeyId !== "string" ||
				!signerKeyId
			) {
				return fail(
					"partial_signature",
					"complete signature",
					"partial signature",
				);
			}
			const actualKeyId = createHash("sha256")
				.update(signerPublicKey)
				.digest("hex");
			const pinnedKeyId = options?.expectedSignerKeyId ?? chainSignerKeyId;
			if (
				actualKeyId !== signerKeyId ||
				(pinnedKeyId !== undefined && actualKeyId !== pinnedKeyId)
			) {
				return fail("signer_mismatch", pinnedKeyId ?? signerKeyId, actualKeyId);
			}
			chainSignerKeyId = actualKeyId;
		} else if (chainSignerKeyId || (options?.requireSignedV2 && sawV2)) {
			return fail("unsigned_receipt", "signed receipt", "unsigned receipt");
		}

		let recomputed: string;
		try {
			const payloadHash = receiptPayloadHash(payload);
			recomputed =
				sawV2 && signerKeyId !== undefined
					? bindProofSigner(payloadHash, signerKeyId)
					: payloadHash;
		} catch {
			return fail(
				"malformed_receipt",
				"hashable receipt payload",
				"invalid receipt payload",
			);
		}
		if (recomputed !== hash) return fail("hash_mismatch", recomputed, hash);

		if (signed && !verifyProofSignature(hash, signature!, signerPublicKey!)) {
			return fail(
				"invalid_signature",
				"valid Ed25519 signature",
				"invalid signature",
			);
		}
		headHash = hash;
		verifiedCount++;
	}

	if (options?.expectedSignerKeyId !== undefined && !chainSignerKeyId) {
		return fail("unsigned_receipt", "signed chain", "unsigned chain");
	}
	if (anchor !== undefined) {
		const expectedHash = typeof anchor === "string" ? anchor : anchor.proofHash;
		const headSeq = verifiedCount - 1;
		const expectedSeq = typeof anchor === "string" ? headSeq : anchor.seq;
		if (expectedHash !== headHash || expectedSeq !== headSeq) {
			return fail(
				"anchor_mismatch",
				`${expectedSeq}:${expectedHash}`,
				`${headSeq}:${headHash}`,
			);
		}
	}
	return { valid: true, total, verifiedCount, headHash };
}

export interface VerifyTipOptions {
	expectedSeq: number;
	expectedHash: string;
	expectedCommitHash: string;
	expectedSignerKeyId?: string;
	requireSignedV2?: boolean;
}

/**
 * Cryptographically verifies a single tip receipt in O(1) against expected
 * head metadata (schema, seq, genesis invariants, v2 hash + signer binding,
 * and Ed25519 signature). Does NOT replace full-chain link verification when
 * the underlying chain file may have been modified out of band.
 */
export function verifyTipReceipt(
	receipt: unknown,
	options: VerifyTipOptions,
): VerifyResult {
	const fail = (
		reason: VerifyReason,
		expected: string,
		got: string,
	): VerifyResult => ({
		valid: false,
		total: 1,
		failAt: options.expectedSeq,
		brokenIndex: options.expectedSeq,
		reason,
		verifiedCount: 0,
		headHash: GENESIS_PREV,
		expected,
		got,
	});

	if (!isReceiptPayload(receipt)) {
		return fail("malformed_receipt", "receipt payload", "invalid receipt schema");
	}
	const { hash, signature, signerPublicKey, signerKeyId, ...payload } = receipt;
	if (
		!Number.isSafeInteger(options.expectedSeq) ||
		options.expectedSeq < 0 ||
		receipt.seq !== options.expectedSeq
	) {
		return fail(
			"invalid_sequence",
			String(options.expectedSeq),
			String(receipt.seq),
		);
	}
	if (receipt.seq === 0) {
		if (receipt.prevProofHash !== GENESIS_PREV) {
			return fail("broken_link", GENESIS_PREV, receipt.prevProofHash);
		}
		if (receipt.commitHash !== GENESIS_HASH) {
			return fail("invalid_genesis", GENESIS_HASH, receipt.commitHash);
		}
	}
	if (receipt.commitHash !== options.expectedCommitHash) {
		return fail(
			"anchor_mismatch",
			options.expectedCommitHash,
			receipt.commitHash,
		);
	}
	if (receipt.hashVersion !== undefined && receipt.hashVersion !== 2) {
		return fail(
			"unsupported_hash_version",
			"legacy or 2",
			String(receipt.hashVersion),
		);
	}

	const isV2 = receipt.hashVersion === 2;
	const signed =
		signature !== undefined ||
		signerPublicKey !== undefined ||
		signerKeyId !== undefined;
	if (signed) {
		if (
			typeof signature !== "string" ||
			!signature ||
			typeof signerPublicKey !== "string" ||
			!signerPublicKey ||
			typeof signerKeyId !== "string" ||
			!signerKeyId
		) {
			return fail(
				"partial_signature",
				"complete signature",
				"partial signature",
			);
		}
		const actualKeyId = createHash("sha256")
			.update(signerPublicKey)
			.digest("hex");
		if (
			actualKeyId !== signerKeyId ||
			(options.expectedSignerKeyId !== undefined &&
				actualKeyId !== options.expectedSignerKeyId)
		) {
			return fail(
				"signer_mismatch",
				options.expectedSignerKeyId ?? signerKeyId,
				actualKeyId,
			);
		}
	} else if (
		options.expectedSignerKeyId !== undefined ||
		(options.requireSignedV2 && isV2)
	) {
		return fail("unsigned_receipt", "signed receipt", "unsigned receipt");
	}

	let recomputed: string;
	try {
		const payloadHash = receiptPayloadHash(payload);
		recomputed =
			isV2 && signerKeyId !== undefined
				? bindProofSigner(payloadHash, signerKeyId)
				: payloadHash;
	} catch {
		return fail(
			"malformed_receipt",
			"hashable receipt payload",
			"invalid receipt payload",
		);
	}
	if (recomputed !== hash) return fail("hash_mismatch", recomputed, hash);
	if (hash !== options.expectedHash) {
		return fail("anchor_mismatch", options.expectedHash, hash);
	}
	if (signed && !verifyProofSignature(hash, signature!, signerPublicKey!)) {
		return fail(
			"invalid_signature",
			"valid Ed25519 signature",
			"invalid signature",
		);
	}

	return { valid: true, total: 1, verifiedCount: 1, headHash: hash };
}
