import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldUseLegacySessionMemoryCache } from "../src/session/memory-refresh.ts";

// Execute the actual TUI startup and fallback sections without importing its
// provider/MCP graph. No real daemon, model warmup, or shared state is touched.
async function tuiMemoryDecision(ensure: () => Promise<unknown>, env: Record<string, string>, lookup: () => string | null, lean = false) {
	const source = await Bun.file(new URL("../src/tui2/shared/index.tsx", import.meta.url)).text();
	const startup = source.slice(source.indexOf("\tconst lean = isLeanRequested();"), source.indexOf("\tconst registry = lean"));
	const fallback = source.slice(source.indexOf("\t// Legacy cross-session cache"), source.indexOf("\tconst memoryHome = runtimeHome();"));
	const body = `${startup}\n${fallback}\nreturn { useLegacyMemoryCache, mnemonicsBin };`;
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	return await new AsyncFunction("ensureMnemonicsDaemon", "process", "findExecutable", "shouldUseLegacySessionMemoryCache", "isLeanRequested", "ac", "log", body)(ensure, { env }, lookup, shouldUseLegacySessionMemoryCache, () => lean, new AbortController(), () => {});
}

test("TUI waits for delayed startup decision before legacy lookup", async () => {
	let settle!: () => void;
	const startup = new Promise<void>(resolve => { settle = resolve; });
	let entered!: () => void;
	const started = new Promise<void>(resolve => { entered = resolve; });
	const env: Record<string, string> = {};
	let lookups = 0;
	let completed = false;
	const decision = tuiMemoryDecision(() => { entered(); return startup; }, env, () => { lookups++; return "mnemonics"; }).then(result => { completed = true; return result; });
	await started;
	await Bun.sleep(30);
	try {
		expect(completed).toBe(false);
		expect(lookups).toBe(0);
		expect(env.SVELKA_MNEMONICS_URL).toBeUndefined();
	} finally {
		// Only the startup owner publishes its verified decision.
		env.SVELKA_MNEMONICS_URL = "http://127.0.0.1:fixture";
		settle();
		await decision;
	}
	expect(await decision).toEqual({ useLegacyMemoryCache: false, mnemonicsBin: null });
	expect(lookups).toBe(0);
});

test("TUI startup failure allows legacy fallback, lean never starts daemon", async () => {
	const failure = await tuiMemoryDecision(async () => { throw new Error("unavailable"); }, {}, () => "mnemonics");
	expect(failure).toEqual({ useLegacyMemoryCache: true, mnemonicsBin: "mnemonics" });
	let starts = 0;
	const lean = await tuiMemoryDecision(async () => { starts++; }, {}, () => "mnemonics", true);
	expect(starts).toBe(0);
	expect(lean).toEqual({ useLegacyMemoryCache: false, mnemonicsBin: null });
});

test("live fixture spawn failure reports error and removes its disposable directory", async () => {
	const root = mkdtempSync(join(tmpdir(), "native-memory-spawn-regression-"));
	const bin = join(root, "bin");
	const temporary = join(root, "tmp");
	mkdirSync(bin);
	mkdirSync(temporary);
	// Executable lookup succeeds, but exec fails: no daemon or model can run.
	writeFileSync(join(bin, "mnemonics"), "#!/nonexistent/svelka-fixture-interpreter\n", { mode: 0o755 });
	try {
		const child = Bun.spawn([process.execPath, new URL("./verify-native-memory-live.ts", import.meta.url).pathname, "--run"], {
			env: { ...process.env, PATH: bin, TMPDIR: temporary, SVELKA_MNEMONICS_URL: "", WIRE_ANNOUNCE: "0" },
			stdout: "pipe", stderr: "pipe",
		});
		const watchdog = setTimeout(() => child.kill(), 15_000);
		try {
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(exitCode).not.toBe(0);
			// Sandboxed runners can reject the fixture's disposable loopback
			// reservation before exec. Both cases must fail promptly and clean up.
			expect(stderr).toMatch(/ENOENT|posix_spawn|No such file|EPERM|Failed to listen/);
			expect(stderr).not.toMatch(/unhandled.*rejection/i);
			expect(readdirSync(temporary)).toEqual([]);
		} finally { clearTimeout(watchdog); }
	} finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);
