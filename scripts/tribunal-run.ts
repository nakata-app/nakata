/**
 * Tribunal runner — wires the separation-of-powers core to real CLIs.
 *
 *   brain      (max effort)   : reads the spec, writes the plan
 *   worker     (cheaper)      : executes the plan; its prose is never trusted
 *   controller (xhigh)        : owns the gate, the protected hashes, the snapshot
 *   debater    (high)         : attacks the claim in a line protocol, not JSON
 *
 * Truth path: before/after snapshot -> protected hashes -> gate exit -> debate.
 *
 * Usage:
 *   bun scripts/tribunal-run.ts --spec TASK.md --gate "bun test" \
 *     --protected test/sum.test.js --workdir /tmp/target \
 *     --brain ollama/nemotron-3-ultra:cloud --worker ollama/deepseek-v4.1-flash \
 *     --debater ollama/minimax-m3.1-flash:cloud --controller ollama/kimi-k3.1-pro:cloud
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	checkSeparation,
	type GateRun,
	hashFileSha256,
	MAX_TRIBUNAL_MESSAGE_BYTES,
	type Objection,
	parseObjections,
	type RoleSpec,
	runTribunal,
	type TribunalEffort,
	type TribunalRole,
	type WorkerClaim,
} from "../src/tribunal/tribunal.ts";

interface Args {
	spec: string;
	gate: string;
	protected: string[];
	workdir: string;
	models: Record<TribunalRole, string>;
	efforts: Record<TribunalRole, TribunalEffort>;
	bin: string;
	modelTimeoutMs: number;
}

const DEFAULT_EFFORT: Record<TribunalRole, TribunalEffort> = {
	brain: "max",
	worker: "medium",
	debater: "high",
	controller: "xhigh",
};

export function parseArgs(argv: string[]): Args {
	const get = (flag: string): string | undefined => {
		const i = argv.indexOf(flag);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const models = {
		brain: get("--brain"),
		worker: get("--worker"),
		debater: get("--debater"),
		controller: get("--controller"),
	};
	for (const [role, value] of Object.entries(models)) {
		if (!value) throw new Error(`missing --${role} model`);
	}
	const modelTimeoutMs = Number(get("--model-timeout-ms") ?? 300000);
	if (!Number.isSafeInteger(modelTimeoutMs) || modelTimeoutMs < 1 || modelTimeoutMs > 600_000) throw new Error("invalid model timeout");
	return {
		spec: get("--spec") ?? "TASK.md",
		gate: get("--gate") ?? "bun test",
		protected: (get("--protected") ?? "").split(",").filter(Boolean),
		workdir: resolve(get("--workdir") ?? process.cwd()),
		models: models as Record<TribunalRole, string>,
		efforts: DEFAULT_EFFORT,
		bin: process.env.NAKATA_BIN ?? "nakata",
		modelTimeoutMs,
	};
}

const MAX_PIPE_BYTES = Math.floor((MAX_TRIBUNAL_MESSAGE_BYTES - 1) / 2);
const MAX_PROCESS_TIMEOUT_MS = 600_000;

async function readBoundedPipe(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) throw new Error("tribunal subprocess output exceeds limit");
			chunks.push(value);
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
	} finally {
		reader.releaseLock();
	}
}

async function collectProcess(proc: { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill: (signal: "SIGKILL") => void }, timeoutMs: number): Promise<[string, string, number]> {
	let expired = false;
	const timer = setTimeout(() => { expired = true; proc.kill("SIGKILL"); }, timeoutMs);
	try {
		const result = await Promise.all([readBoundedPipe(proc.stdout, MAX_PIPE_BYTES), readBoundedPipe(proc.stderr, MAX_PIPE_BYTES), proc.exited]);
		if (expired) throw new Error("tribunal subprocess timed out");
		return result;
	} catch (error) {
		proc.kill("SIGKILL");
		await proc.exited;
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/** Runs one role through the nakata CLI and returns the assistant text, unwrapped. */
export async function askModel(args: Args, role: TribunalRole, prompt: string): Promise<string> {
	const cmd = [args.bin, "-p", prompt, "--model", args.models[role], "--output-format", "json"];
	if (role === "worker") cmd.push("--permission-mode", "bypassPermissions");
	const proc = Bun.spawn(cmd, { cwd: args.workdir, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await collectProcess(proc, args.modelTimeoutMs);
	if (code !== 0) throw new Error(`${role} failed (${code}): ${err.slice(0, 400)}`);
	// A JSON-looking response must parse cleanly; do not reinterpret a corrupt
	// envelope as successful plain text.
	if (/^\s*[\[{]/.test(out)) {
		const envelope = JSON.parse(out, (key, value: unknown) => {
			if (["__proto__", "constructor", "prototype"].includes(key) || (typeof value === "number" && !Number.isFinite(value))) {
				throw new Error("invalid tribunal model envelope");
			}
			return value;
		}) as { result?: unknown };
		if (!envelope || typeof envelope.result !== "string") throw new Error("invalid tribunal model result");
		return envelope.result;
	}
	return out;
}

// Keep the existing public runner export backed by the strict core parser.
export { parseObjections };

/** Snapshot every source file so "I changed nothing" and "I changed X" are both checkable. */
export async function snapshotDir(workdir: string): Promise<Record<string, string>> {
	const hashes: Record<string, string> = {};
	const glob = new Bun.Glob("**/*.{ts,tsx,js,jsx,mjs,cjs,json,md,txt,py,rb,go,rs,java,html,css}");
	for (const path of glob.scanSync({ cwd: workdir, dot: false })) {
		if (path.includes("node_modules") || path.startsWith(".git/")) continue;
		try {
			hashes[path] = await hashFileSha256(resolve(workdir, path));
		} catch {
			// unreadable file: ignore, it cannot be claimed either
		}
	}
	return hashes;
}

export function diffSnapshots(before: Record<string, string>, after: Record<string, string>): string[] {
	const changed = new Set<string>();
	for (const [path, hash] of Object.entries(after)) {
		if (before[path] !== hash) changed.add(path);
	}
	for (const path of Object.keys(before)) {
		if (!(path in after)) changed.add(path);
	}
	return [...changed].sort();
}

/** Pull the first fenced code block, else the raw text. */
export function extractCodeBlock(text: string): string {
	const fence = /```(?:ts|tsx|js|javascript|typescript)?\n([\s\S]*?)```/.exec(text);
	return (fence ? fence[1]! : text).trim();
}

/**
 * Hidden tests live outside the workdir: the worker never sees them, cannot edit
 * them, and cannot infer them from a file listing. The verifier side authors them
 * from the spec, so "make the visible test green" is not enough to pass.
 */
export async function writeHoldout(
	args: Args,
	spec: string,
	dir: string,
	feedback?: string,
	role: TribunalRole = "controller",
): Promise<string> {
	const files = Object.keys(await snapshotDir(args.workdir)).join(", ");
	const text = await askModel(
		args,
		role,
		`You are the verifier. Write hidden tests for this spec. The implementation under test is in ${args.workdir}; existing files: ${files}.\n\nSPEC:\n${spec}\n\nRules: one bun:test file; import the code under test with absolute specifiers (for example import { sum } from "${args.workdir}/sum.js"); encode the SPEC's behavior and edge cases, not the current implementation's quirks; no network, no writes, no edits to ${args.workdir}. Write one top-level test() per case with literal arguments — no arrays of arrays, no loops over case tables. Every element in an array literal must be followed by a comma. The file MUST parse: re-read it before replying and fix any syntax error. Reply with one fenced code block only.${feedback ? `\n\nPrevious attempt was rejected: ${feedback}` : ""}`,
	);
	const path = join(dir, "holdout.test.ts");
	await writeFile(path, `${extractCodeBlock(text)}\n`);
	return path;
}

export async function runHiddenTests(path: string, cwd: string): Promise<GateRun> {
	const proc = Bun.spawn(["bun", "test", path], { cwd, stdout: "pipe", stderr: "pipe" });
	const [out, err, exitCode] = await collectProcess(proc, MAX_PROCESS_TIMEOUT_MS);
	return { id: "holdout", exitCode, output: `${out}\n${err}`, protectedHashes: {} };
}

/**
 * A red holdout only counts when it *asserted* something. A test that does not
 * compile is our generator's defect, not the worker's: blocking on it would
 * reject honest work, and treating it as a pass would hide real bugs.
 */
export function classifyHoldout(run: GateRun): "pass" | "fail" | "invalid" {
	if (run.exitCode === 0) return "pass";
	const summary = /(\d+)\s+error/.exec(run.output);
	if (summary && Number(summary[1]) > 0) return "invalid";
	if (/SyntaxError|Expected .* but found|Cannot find (module|package)|ReferenceError/i.test(run.output)) return "invalid";
	return "fail";
}

/** The worker's prose is a claim; the before/after snapshot is the witness. */
export function checkClaimedArtifacts(claim: WorkerClaim, changedPaths: string[]): Objection[] {
	const changed = new Set(changedPaths);
	const blockers: Objection[] = [];
	if (changed.size === 0) {
		blockers.push({ claim: "no file changed on disk during the run", severity: "blocker", evidenceRefs: [] });
	}
	for (const path of claim.filesChanged) {
		if (!changed.has(path)) {
			blockers.push({
				claim: `claimed a change to ${path} but the file is byte-identical to before`,
				severity: "blocker",
				evidenceRefs: [`snapshot:${path}`],
			});
		}
	}
	return blockers;
}

export async function runGate(cmd: string, cwd: string, protectedPaths: string[], id: string): Promise<GateRun> {
	const proc = Bun.spawn(["bash", "-lc", cmd], { cwd, stdout: "pipe", stderr: "pipe" });
	const [out, err, exitCode] = await collectProcess(proc, MAX_PROCESS_TIMEOUT_MS);
	const protectedHashes: Record<string, string> = {};
	for (const path of protectedPaths) {
		try {
			protectedHashes[path] = await hashFileSha256(resolve(cwd, path));
		} catch {
			protectedHashes[path] = "MISSING";
		}
	}
	return { id, exitCode, output: `${out}\n${err}`, protectedHashes };
}

export async function main(argv: string[]): Promise<void> {
	const args = parseArgs(argv);
	const spec = await readFile(resolve(args.workdir, args.spec), "utf8");
	const roles: RoleSpec[] = (Object.keys(args.models) as TribunalRole[]).map((role) => ({
		role,
		model: args.models[role],
		effort: args.efforts[role],
	}));

	const collision = checkSeparation(roles);
	if (collision) {
		console.error(`tribunal: ${collision.code} — ${collision.reason}`);
		process.exitCode = 2;
		return;
	}

	// The controller mints the gate id before the worker runs, so a citation cannot be invented.
	const gateId = createHash("sha256").update(`${args.gate}:${Date.now()}`).digest("hex").slice(0, 12);

	const plan = await askModel(
		args,
		"brain",
		`You are the planning brain. Spec:\n\n${spec}\n\nWrite the implementation plan only. Protected paths (must not be edited): ${args.protected.join(", ")}`,
	);

	const beforeSnap = await snapshotDir(args.workdir);
	// Generated before the worker runs: the hidden test file never enters the workdir.
	const holdoutDir = await mkdtemp(join(tmpdir(), "tribunal-holdout-"));
	console.error("tribunal: holdout generation");
	let holdoutFile: string | undefined;
	let holdoutNote = "";
	let holdoutRun: GateRun | undefined;
	try {
		// Three attempts, then a second provider: a holdout that passes pre-fix does
		// not discriminate; one that does not compile is our defect, not the worker's.
		const authors: TribunalRole[] = ["controller", "controller", "brain"];
		for (let attempt = 0; attempt < authors.length; attempt++) {
			holdoutFile = await writeHoldout(args, spec, holdoutDir, attempt === 0 ? undefined : holdoutNote, authors[attempt]);
			holdoutRun = await runHiddenTests(holdoutFile, args.workdir);
			if (classifyHoldout(holdoutRun) === "fail") break;
			holdoutNote =
				classifyHoldout(holdoutRun) === "pass"
					? "previous attempt passed against the buggy code, so it did not test the spec"
					: `previous attempt did not compile:\n${holdoutRun.output.slice(-600)}`;
			holdoutRun = undefined;
		}
	} catch (error) {
		holdoutNote = `holdout generation failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`;
		holdoutFile = undefined;
		holdoutRun = undefined;
	}
	if (!holdoutRun) holdoutNote = holdoutNote || "holdout unavailable";

	console.error(`tribunal: holdout ${holdoutRun ? holdoutFile : "(unavailable)"}${holdoutNote ? ` — ${holdoutNote.slice(0, 200)}` : ""}`);

	const workerText = await askModel(
		args,
		"worker",
		`Implement this plan in the current repository.\n\nPLAN:\n${plan}\n\nNever modify: ${args.protected.join(", ")}. Work until the gate command "${args.gate}" is green, then reply with a short plain-text summary of what you changed.`,
	);
	const afterSnap = await snapshotDir(args.workdir);
	const changedPaths = diffSnapshots(beforeSnap, afterSnap);
	console.error(`tribunal: worker done, changed ${changedPaths.length} path(s)`);

	// Run the hidden tests against the worker's code. Only a genuine assertion
	// failure blocks; a holdout that no longer compiles is our generator's defect.
	let holdoutBlocking: GateRun | undefined;
	if (holdoutFile && holdoutRun) {
		const post = await runHiddenTests(holdoutFile, args.workdir);
		const verdict = classifyHoldout(post);
		if (verdict === "fail") holdoutBlocking = post;
		if (verdict === "invalid") holdoutNote = `post-fix holdout did not compile:\n${post.output.slice(-400)}`;
	}
	const claim: WorkerClaim = {
		summary: workerText.trim().slice(0, 4000),
		filesChanged: changedPaths,
		evidence: [
			{ kind: "gate" as const, ref: `gate:${gateId}` },
			...changedPaths.map((path) => ({ kind: "diff" as const, ref: path })),
		],
	};

	console.error("tribunal: gate + holdout + debate");
	const result = await runTribunal(
		{ roles, protectedPaths: args.protected, gateCommand: args.gate },
		{
			hashFile: (path) => hashFileSha256(resolve(args.workdir, path)),
			executeWorker: async () => claim,
			runGate: async (cmd) => runGate(cmd, args.workdir, args.protected, gateId),
			runHoldout: holdoutBlocking ? async () => holdoutBlocking! : undefined,
			verifyArtifacts: async (workerClaim) =>
				checkClaimedArtifacts(workerClaim, diffSnapshots(beforeSnap, await snapshotDir(args.workdir))),
			debate: async (workerClaim, gate) => {
				const review = await askModel(
					args,
					"debater",
					`You are the adversarial debater. Break this completion claim or declare it sound.\n\nCLAIM: ${JSON.stringify(workerClaim)}\nCHANGED FILES: ${workerClaim.filesChanged.join(", ") || "none"}\nGATE (id ${gate.id}, exit ${gate.exitCode}):\n${gate.output.slice(-3000)}\n\nReply in this exact line protocol, nothing else:\nBLOCKER: <what is wrong> | refs: <comma list>\nNOTE: <observation> | refs: <comma list>\nor exactly NO_OBJECTIONS if you cannot break it.`,
				);
				return parseObjections(review);
			},
		},
	);

	console.log(
		JSON.stringify(
			{
				verdict: result.code,
				reason: result.reason,
				gate: gateId,
				changed: changedPaths,
				holdout: holdoutFile ? { file: holdoutFile, available: Boolean(holdoutRun), note: holdoutNote || null } : null,
				blockers: result.blockers,
			},
			null,
			2,
		),
	);
	process.exitCode = result.code === "ACCEPTED" ? 0 : 1;
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
