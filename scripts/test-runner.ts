import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

export interface CommandResult {
	ok: boolean;
	output: string;
	timedOut: boolean;
	durationMs: number;
}

export interface SuiteResult extends CommandResult {
	suite: string;
	summary: string;
}

export interface RunCommandOptions {
	timeoutMs: number;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

export interface RunSuitesOptions {
	concurrency: number;
	/** Suites with timing or shared-resource assumptions. They run one-by-one
	 * after the parallel phase, with no other suite active. */
	serialSuites?: ReadonlySet<string>;
	runSuite: (suite: string) => Promise<SuiteResult>;
	onResult?: (result: SuiteResult) => void;
}

export function collectTestFiles(root: string): string[] {
	const files: string[] = [];
	function walk(directory: string): void {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				walk(path);
			} else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
				files.push(path);
			}
		}
	}
	walk(root);
	return files.sort();
}

export async function runCommand(
	command: string[],
	options: RunCommandOptions,
): Promise<CommandResult> {
	if (command.length === 0) throw new Error("command must not be empty");
	if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
		throw new Error("timeoutMs must be positive");
	}

	const startedAt = performance.now();
	const detached = process.platform !== "win32";
	const child = spawn(command[0]!, command.slice(1), {
		cwd: options.cwd,
		env: options.env,
		stdio: ["ignore", "pipe", "pipe"],
		detached,
	});
	const chunks: Buffer[] = [];
	child.stdout.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
	child.stderr.on("data", (chunk) => chunks.push(Buffer.from(chunk)));

	let timedOut = false;
	let forceSettle: ReturnType<typeof setTimeout> | undefined;
	const killTree = () => {
		try {
			if (detached && child.pid) process.kill(-child.pid, "SIGKILL");
			else child.kill("SIGKILL");
		} catch {
			try { child.kill("SIGKILL"); } catch { /* already gone */ }
		}
	};

	const exitCode = await new Promise<number | null>((resolve, reject) => {
		let settled = false;
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(forceSettle);
			resolve(code);
		};
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(forceSettle);
			reject(error);
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killTree();
			// A descendant can keep inherited stdout/stderr open after its parent
			// dies. Never let pipe-drain semantics turn a per-suite timeout into
			// an unbounded full-gate hang.
			forceSettle = setTimeout(() => {
				// Only the timeout path destroys the pipes: a descendant may still hold
				// them open, and leaving them attached would buffer forever. On the
				// normal 'close' path destroying here dropped the child's final buffered
				// writes, which is why failing suites reported a fail count with none of
				// their FAIL lines ever reaching the log.
				child.stdout.destroy();
				child.stderr.destroy();
				finish(null);
			}, 500);
		}, options.timeoutMs);
		child.once("error", fail);
		child.once("close", finish);
	});

	return {
		ok: !timedOut && exitCode === 0,
		output: Buffer.concat(chunks).toString("utf8"),
		timedOut,
		durationMs: Math.round(performance.now() - startedAt),
	};
}

export async function runSuites(
	suites: readonly string[],
	options: RunSuitesOptions,
): Promise<SuiteResult[]> {
	if (
		!Number.isInteger(options.concurrency) ||
		options.concurrency < 1
	) {
		throw new Error("concurrency must be a positive integer");
	}

	const results = new Array<SuiteResult>(suites.length);
	const parallelIndices: number[] = [];
	const serialIndices: number[] = [];
	for (let index = 0; index < suites.length; index++) {
		const target = options.serialSuites?.has(suites[index]!)
			? serialIndices
			: parallelIndices;
		target.push(index);
	}

	async function runPhase(indices: readonly number[], concurrency: number) {
		let nextIndex = 0;
		async function worker(): Promise<void> {
			while (true) {
				const phaseIndex = nextIndex++;
				if (phaseIndex >= indices.length) return;
				const index = indices[phaseIndex]!;
				const result = await options.runSuite(suites[index]!);
				results[index] = result;
				options.onResult?.(result);
			}
		}
		const workerCount = Math.min(concurrency, indices.length);
		await Promise.all(Array.from({ length: workerCount }, () => worker()));
	}

	await runPhase(parallelIndices, options.concurrency);
	await runPhase(serialIndices, 1);
	return results;
}
