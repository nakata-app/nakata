import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign,
	verify,
} from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CommitReceipt } from "./types.ts";

export const PROOF_KEY_FILES = [
	"signing-key.pem",
	"signing-key.pub.pem",
] as const;

export interface ProofIdentity {
	privateKey: string;
	publicKey: string;
	keyId: string;
}

function keyId(publicKey: string): string {
	return createHash("sha256").update(publicKey).digest("hex");
}

function readPrivateKey(path: string): string | undefined {
	let fd: number;
	try {
		fd = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		if (!fstatSync(fd).isFile())
			throw new Error("proof signing key must be a regular file");
		fchmodSync(fd, 0o600);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function publishKey(
	path: string,
	pem: string,
	mode: number,
	exclusive = false,
): void {
	const current = lstatSync(path, { throwIfNoEntry: false });
	if (current && !current.isFile())
		throw new Error("proof signing key must be a regular file");
	const tmp = `${path}.tmp`;
	const fd = openSync(tmp, "wx", mode);
	try {
		try {
			writeFileSync(fd, pem, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (exclusive) linkSync(tmp, path);
		else renameSync(tmp, path);
	} finally {
		if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
	}
}

export function loadOrCreateProofIdentity(dir: string): ProofIdentity {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const directory = openSync(
		dir,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		fchmodSync(directory, 0o700);
		const [privateName, publicName] = PROOF_KEY_FILES;
		const privatePath = join(dir, privateName);
		const publicPath = join(dir, publicName);
		let privateKey = readPrivateKey(privatePath);
		if (privateKey === undefined) {
			const pair = generateKeyPairSync("ed25519");
			privateKey = pair.privateKey
				.export({ type: "pkcs8", format: "pem" })
				.toString();
			try {
				publishKey(privatePath, privateKey, 0o600, true);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const existing = readPrivateKey(privatePath);
				if (existing === undefined) throw error;
				privateKey = existing;
			}
		}
		const key = createPublicKey(privateKey);
		if (key.asymmetricKeyType !== "ed25519")
			throw new Error("proof signing key is not Ed25519");
		const publicKey = key.export({ type: "spki", format: "pem" }).toString();
		publishKey(publicPath, publicKey, 0o644);
		fsyncSync(directory);
		return { privateKey, publicKey, keyId: keyId(publicKey) };
	} finally {
		closeSync(directory);
	}
}

export function bindProofSigner(
	payloadHash: string,
	signerKeyId: string,
): string {
	return createHash("sha256")
		.update("svelka-pc-v2-signer\0")
		.update(payloadHash)
		.update(signerKeyId)
		.digest("hex");
}

export function signProofHash(hash: string, privateKey: string): string {
	return sign(
		null,
		Buffer.from(hash, "utf8"),
		createPrivateKey(privateKey),
	).toString("base64");
}

export function verifyProofSignature(
	hash: string,
	signature: string,
	publicKey: string,
): boolean {
	try {
		if (signature.length !== 88) return false;
		const bytes = Buffer.from(signature, "base64");
		if (bytes.length !== 64 || bytes.toString("base64") !== signature)
			return false;
		const key = createPublicKey(publicKey);
		return (
			key.asymmetricKeyType === "ed25519" &&
			verify(null, Buffer.from(hash, "utf8"), key, bytes)
		);
	} catch {
		return false;
	}
}

export function signReceipt(
	receipt: CommitReceipt,
	identity: ProofIdentity,
): CommitReceipt {
	const hash =
		receipt.hashVersion === 2 && receipt.signerKeyId === undefined
			? bindProofSigner(receipt.hash, identity.keyId)
			: receipt.hash;
	if (
		receipt.signerKeyId !== undefined &&
		receipt.signerKeyId !== identity.keyId
	) {
		throw new Error("proof receipt already belongs to another signer");
	}
	return {
		...receipt,
		hash,
		signature: signProofHash(hash, identity.privateKey),
		signerPublicKey: identity.publicKey,
		signerKeyId: identity.keyId,
	};
}
