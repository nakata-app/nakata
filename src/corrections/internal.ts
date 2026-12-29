import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { rememberAdaptiveRuntimeContext } from "./adaptive-runtime-context.ts";
import { isGitDirectorySync } from "../utils/git-detect.ts";
import type { ProjectAttestation, SessionAttestation } from "./types.ts";

const projectAttestations = new WeakSet<object>();
const sessionAttestations = new WeakSet<object>();

export interface RuntimeAttestationInput {
	cwd: string;
	sessionId: string;
}

function execGit(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			args,
			{
				cwd,
				encoding: "utf8",
				timeout: 5000,
				windowsHide: true,
			},
			(error, stdout) => {
				if (error) reject(error);
				else resolve(stdout.trim());
			},
		);
	});
}

function buildAttestations(
	sessionId: string,
	top: string,
	head: string,
	common: string,
): {
	projectAttestation: ProjectAttestation;
	sessionAttestation: SessionAttestation;
} {
	const root = realpathSync(top);
	const commonPath = realpathSync(resolve(root, common));
	const stat = statSync(commonPath);
	const projectAttestation = Object.freeze({
		digest: createHash("sha256").update(`${commonPath}\0${stat.dev}\0${stat.ino}`).digest("hex"),
		head,
	});
	const sessionAttestation = Object.freeze({
		digest: createHash("sha256").update(`runtime-session\0${sessionId}`).digest("hex"),
	});
	projectAttestations.add(projectAttestation);
	sessionAttestations.add(sessionAttestation);
	return { projectAttestation, sessionAttestation };
}

export async function attestRuntimeContextAsync(
	input: RuntimeAttestationInput,
): Promise<{
	projectAttestation: ProjectAttestation;
	sessionAttestation: SessionAttestation;
}> {
	if (!input.sessionId.trim()) throw new Error("session attestation requires an id");
	const canonical = realpathSync(input.cwd);
	if (!isGitDirectorySync(canonical)) {
		throw new Error("project attestation requires an initialized git repository with HEAD");
	}
	const [top, head, common] = await Promise.all([
		execGit(canonical, ["rev-parse", "--show-toplevel"]),
		execGit(canonical, ["rev-parse", "HEAD"]),
		execGit(canonical, ["rev-parse", "--git-common-dir"]),
	]);
	const attested = buildAttestations(input.sessionId, top, head, common);
	rememberAdaptiveRuntimeContext(input.sessionId, canonical, attested.projectAttestation.digest);
	return attested;
}

/** Internal trust boundary for the Svelka runtime lifecycle. Not part of the public corrections API. */
export function attestRuntimeContext(input: RuntimeAttestationInput): {
	projectAttestation: ProjectAttestation;
	sessionAttestation: SessionAttestation;
} {
	if (!input.sessionId.trim()) throw new Error("session attestation requires an id");
	const canonical = realpathSync(input.cwd);
	if (!isGitDirectorySync(canonical)) {
		throw new Error("project attestation requires an initialized git repository with HEAD");
	}
	const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: canonical, encoding: "utf8" });
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: canonical, encoding: "utf8" });
	const common = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: canonical, encoding: "utf8" });
	if (top.status !== 0 || head.status !== 0 || common.status !== 0) throw new Error("project attestation requires an initialized git repository with HEAD");
	const attested = buildAttestations(
		input.sessionId,
		top.stdout.trim(),
		head.stdout.trim(),
		common.stdout.trim(),
	);
	rememberAdaptiveRuntimeContext(input.sessionId, canonical, attested.projectAttestation.digest);
	return attested;
}

export function trustedDigests(
	project: ProjectAttestation | undefined,
	session: SessionAttestation | undefined,
): { project: string; session: string } {
	if (!project || !projectAttestations.has(project as object) || !session || !sessionAttestations.has(session as object)) {
		throw new Error("global correction requires trusted runtime project and session attestations");
	}
	return { project: project.digest, session: session.digest };
}
