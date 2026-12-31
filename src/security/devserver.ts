// Security scanner dev-server lifecycle manager. Project code is untrusted:
// run it with a minimal environment, drain its output, and invoke the package
// script without reparsing shell-like text ourselves.
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export interface DevServerInfo {
	url: string;
	port: number;
	kill: () => void;
}

export interface DevProfile {
	command: string;
	args: string[];
	port: number;
	readyPattern?: RegExp;
}

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_READY_TAIL_CHARS = 64 * 1024;
const FORCE_KILL_ESCALATION_MS = 1_500;

const SAFE_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"TZ",
	"LANG",
	"LANGUAGE",
	"LC_ALL",
	"LC_CTYPE",
	"TMPDIR",
	"TMP",
	"TEMP",
	"SystemRoot",
	"SystemDrive",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"ComSpec",
	"PATHEXT",
];

export function safeProjectEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { NODE_ENV: "development" };
	for (const key of SAFE_ENV_KEYS) {
		const value = process.env[key];
		if (typeof value === "string") env[key] = value;
	}
	return env;
}

function readBoundedRegularFile(filePath: string, maxBytes: number): string | null {
	let fd: number | undefined;
	try {
		const stat = lstatSync(filePath);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
			return null;
		}
		const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(filePath, openFlags);
		const fstat = fstatSync(fd);
		if (!fstat.isFile() || fstat.size > maxBytes) {
			return null;
		}
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(8192);
		let total = 0;
		for (
			let bytesRead = readSync(fd, scratch, 0, scratch.length, null);
			bytesRead > 0;
			bytesRead = readSync(fd, scratch, 0, scratch.length, null)
		) {
			total += bytesRead;
			if (total > maxBytes) return null;
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
	}
}

export function detectDevProfile(projectDir: string): DevProfile | null {
	const pkgPath = join(projectDir, "package.json");
	const raw = readBoundedRegularFile(pkgPath, MAX_PACKAGE_JSON_BYTES);
	if (raw === null) return null;
	let pkg: Record<string, unknown>;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		pkg = parsed as Record<string, unknown>;
	} catch {
		return null;
	}
	const scripts =
		pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)
			? (pkg.scripts as Record<string, unknown>)
			: {};
	const dev = typeof scripts.dev === "string" ? scripts.dev : "";
	if (!dev) return null;
	const base: Pick<DevProfile, "command" | "args"> = {
		// Svelka itself runs under Bun; `bun run dev` lets package.json own shell
		// parsing while we keep spawn(command,args) shell-free.
		command: process.execPath,
		args: ["run", "dev"],
	};
	if (dev.includes("wrangler")) {
		return {
			...base,
			port: 8787,
			readyPattern: /Ready on|Listening on|http:\/\/localhost/,
		};
	}
	if (dev.includes("next")) {
		return {
			...base,
			port: 3000,
			readyPattern: /Ready in|started server/,
		};
	}
	if (dev.includes("vite")) {
		return {
			...base,
			port: 5173,
			readyPattern: /Local:.*localhost/,
		};
	}
	if (dev.includes("node") || dev.includes("ts-node") || dev.includes("bun")) {
		return { ...base, port: 3000 };
	}
	return null;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function waitForPort(
	port: number,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted) return false;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;

	const deadline = Date.now() + timeoutMs;
	while (!signal?.aborted && Date.now() < deadline) {
		const remainingBeforeFetch = deadline - Date.now();
		if (remainingBeforeFetch <= 0) break;
		const attemptTimeout = AbortSignal.timeout(Math.min(500, remainingBeforeFetch));
		const fetchSignal = signal ? AbortSignal.any([signal, attemptTimeout]) : attemptTimeout;
		try {
			const response = await fetch(`http://127.0.0.1:${port}/`, {
				redirect: "manual",
				signal: fetchSignal,
			});
			void response.body?.cancel().catch(() => {
				/* ignore body cancel errors */
			});
			if (response.status < 600) return true;
		} catch {
			/* not ready or aborted */
		}
		if (signal?.aborted) return false;
		const remainingAfterFetch = deadline - Date.now();
		if (remainingAfterFetch <= 0) break;
		await sleepWithAbort(Math.min(500, remainingAfterFetch), signal);
	}
	return false;
}

function isProcessGroupAlive(pid: number | undefined): boolean {
	if (typeof pid !== "number" || pid <= 0) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export async function startDevServer(
	projectDir: string,
): Promise<DevServerInfo | null> {
	const profile = detectDevProfile(projectDir);
	if (!profile) return null;

	const detached = process.platform !== "win32";
	let child: ChildProcess;
	try {
		child = spawn(profile.command, profile.args, {
			cwd: projectDir,
			stdio: ["ignore", "pipe", "pipe"],
			detached,
			env: safeProjectEnv(),
		});
	} catch {
		return null;
	}

	let dead = false;
	let killed = false;
	let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

	const clearForceKillTimer = (): void => {
		if (forceKillTimer !== null) {
			clearTimeout(forceKillTimer);
			forceKillTimer = null;
		}
	};

	const sendSignal = (sig: NodeJS.Signals): void => {
		if (detached && typeof child.pid === "number" && child.pid > 0) {
			try {
				process.kill(-child.pid, sig);
				return;
			} catch {
				/* fall back to direct child kill */
			}
		}
		try {
			child.kill(sig);
		} catch {
			/* already gone */
		}
	};

	const kill = (): void => {
		if (killed) return;
		killed = true;
		sendSignal("SIGTERM");
		if (!dead || (detached && isProcessGroupAlive(child.pid))) {
			forceKillTimer = setTimeout(() => {
				forceKillTimer = null;
				sendSignal("SIGKILL");
			}, FORCE_KILL_ESCALATION_MS);
			forceKillTimer.unref?.();
		}
	};

	const portReady = await new Promise<boolean>((resolve) => {
		const waitController = new AbortController();
		const timeout = setTimeout(() => finish(false), 30_000);
		timeout.unref?.();
		let resolved = false;
		function finish(value: boolean): void {
			if (resolved) return;
			resolved = true;
			clearTimeout(timeout);
			waitController.abort();
			resolve(value);
		}

		child.on("error", () => {
			dead = true;
			clearForceKillTimer();
			finish(false);
		});
		child.on("exit", () => {
			dead = true;
			if (!detached || !isProcessGroupAlive(child.pid)) {
				clearForceKillTimer();
			}
			finish(false);
		});

		// Always attach data listeners so a verbose child cannot block on a full
		// pipe before opening its port. Stop matching once settled while keeping
		// streams drained cheaply. Each stream decodes through its own
		// StringDecoder and matches against a bounded tail so a ready line split
		// across data chunks (or mid-UTF-8 character) is still recognized.
		const outDec = new StringDecoder("utf8");
		const errDec = new StringDecoder("utf8");
		const readyPattern = profile.readyPattern;
		const makeOnData = (decoder: StringDecoder): { onData: (chunk: Buffer) => void; flush: () => void } => {
			let tail = "";
			const match = (text: string): void => {
				if (!text || resolved || !readyPattern) return;
				tail = (tail + text).slice(-MAX_READY_TAIL_CHARS);
				const code = tail.charCodeAt(0);
				if (code >= 0xdc00 && code <= 0xdfff) tail = tail.slice(1);
				if (readyPattern.test(tail)) finish(true);
			};
			return {
				onData: (chunk: Buffer) => match(decoder.write(chunk)),
				flush: () => match(decoder.end()),
			};
		};
		const outStream = makeOnData(outDec);
		const errStream = makeOnData(errDec);
		child.stdout?.on("data", outStream.onData);
		child.stderr?.on("data", errStream.onData);
		child.on("close", () => {
			outStream.flush();
			errStream.flush();
		});

		void waitForPort(profile.port, 28_000, waitController.signal).then(finish);
	});

	if (!portReady || dead) {
		kill();
		return null;
	}

	return {
		url: `http://127.0.0.1:${profile.port}`,
		port: profile.port,
		kill,
	};
}
