// Svelka Proof Chain, external anchoring via git notes.
// The chain head (seq:proofHash) is written to the commit object as git notes.
// If the notes are pushed to a remote (git push origin refs/notes/svelka-proof)
// the chain becomes verifiable outside this machine.

import { execFileSync } from "node:child_process";

export const NOTES_REF = "refs/notes/svelka-proof";

function gitNotes(args: string[], cwd?: string): string {
	return execFileSync("git", ["notes", `--ref=${NOTES_REF}`, ...args], {
		cwd,
		timeout: 3_000,
		killSignal: "SIGKILL",
		maxBuffer: 64 * 1024,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

export interface Anchor {
	seq: number;
	proofHash: string;
}

export function anchorReceipt(
	commitHash: string,
	seq: number,
	proofHash: string,
	cwd?: string,
): boolean {
	if (
		commitHash.length < 7 ||
		commitHash.length > 64 ||
		/[^0-9a-f]/.test(commitHash)
	)
		return false;
	if (!Number.isSafeInteger(seq) || seq < 0) return false;
	if (
		proofHash.length === 0 ||
		proofHash.length > 64 ||
		/[^0-9a-f]/.test(proofHash)
	)
		return false;
	try {
		gitNotes(["add", "-f", "-m", `${seq}:${proofHash}`, commitHash], cwd);
		return true;
	} catch {
		return false;
	}
}

export function readAnchor(commitHash: string, cwd?: string): Anchor | null {
	if (
		commitHash.length < 7 ||
		commitHash.length > 64 ||
		/[^0-9a-f]/.test(commitHash)
	)
		return null;
	try {
		const out = gitNotes(["show", commitHash], cwd);
		const match = /^(0|[1-9][0-9]*):([0-9a-f]{1,64})\r?\n?$/.exec(out);
		if (!match || match[0] !== out) return null;
		const seq = Number(match[1]);
		if (!Number.isSafeInteger(seq)) return null;
		return { seq, proofHash: match[2] };
	} catch {
		return null;
	}
}
