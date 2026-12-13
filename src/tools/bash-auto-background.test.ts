import { afterEach, describe, expect, it } from "bun:test";
import { bashTool, shouldAutoBackgroundLongOperation, shouldAutoBackgroundWait } from "./bash.ts";
import { kill } from "./bg-process.ts";
import type { ToolContext } from "./types.ts";

const previous = process.env.SVELKA_AUTO_BACKGROUND_WAITS;
afterEach(() => {
	if (previous === undefined) delete process.env.SVELKA_AUTO_BACKGROUND_WAITS;
	else process.env.SVELKA_AUTO_BACKGROUND_WAITS = previous;
});

const ctx = (): ToolContext => ({ cwd: "/tmp", env: {} } as ToolContext);

describe("Bash long-wait auto background", () => {
	it("auto-detaches bare sleep above the threshold", () => {
		expect(shouldAutoBackgroundWait("sleep 40")).toBe(true);
		expect(shouldAutoBackgroundWait("sleep 120")).toBe(true);
		expect(shouldAutoBackgroundWait("sleep 1m")).toBe(true);
		expect(shouldAutoBackgroundWait("sleep 29")).toBe(false);
		expect(shouldAutoBackgroundWait("sleep 5")).toBe(false);
	});

	it("recognizes long read-only monitoring chains", () => {
		expect(shouldAutoBackgroundWait(
			"sleep 240; ls -lt /tmp/sonji-seeds/ | head -8; pgrep -f xtts-batch >/dev/null 2>&1 && echo calisiyor || echo bitti",
		)).toBe(true);
		expect(shouldAutoBackgroundWait("sleep 29; echo done")).toBe(false);
	});

	it("fails closed for delayed mutations or non-null redirects", () => {
		expect(shouldAutoBackgroundWait("sleep 240; rm -rf /tmp/example")).toBe(false);
		expect(shouldAutoBackgroundWait("sleep 240; echo done > /tmp/result")).toBe(false);
		expect(shouldAutoBackgroundWait("sleep 240; curl https://example.com")).toBe(false);
	});

	it("recognizes long Docker pulls/builds with presentation-only pipes", () => {
		expect(shouldAutoBackgroundLongOperation(
			"docker pull bkimminich/juice-shop:latest 2>&1 | tail -3",
		)).toBe(true);
		expect(shouldAutoBackgroundLongOperation("docker build -t app .")).toBe(true);
		expect(shouldAutoBackgroundLongOperation("docker buildx build --platform linux/amd64 .")).toBe(true);
		expect(shouldAutoBackgroundLongOperation("docker compose up --build")).toBe(true);
		expect(shouldAutoBackgroundLongOperation("cd /tmp/project && docker compose pull | head -5")).toBe(true);
	});

	it("auto-detaches build/test commands without stealing chained mutations", () => {
		for (const command of ["npm run build", "bun run build", "pnpm run verify", "yarn build", "cargo build --release", "bash scripts/build-nakata.sh", "cd /tmp/repo && npm run build 2>&1 | tail -5"]) {
			expect(shouldAutoBackgroundLongOperation(command)).toBe(true);
		}
		for (const command of ["npm run build && git push", "npm run build; echo OK", "npm run build | tee /tmp/output.log", "npm -v", "ls -l", "npm run lint"]) {
			expect(shouldAutoBackgroundLongOperation(command)).toBe(false);
		}
	});

	it("auto-detaches shell loops whatever their body holds", () => {
		for (const command of [
			"for b in main master; do curl -s -m 20 -o x.swift \"https://x/$b\"; done",
			"cd /tmp && for T in a b; do ./run \"$T\"; done",
			"while kill -0 123 2>/dev/null; do sleep 5; done",
			"for f in $(ls *.log); do\n  grep -c err \"$f\"\ndone",
		]) {
			expect(shouldAutoBackgroundLongOperation(command)).toBe(true);
		}
		expect(shouldAutoBackgroundLongOperation("forEach ./x")).toBe(false);
	});

	it("auto-detaches known Sonji voice generators without broad Python detaching", () => {
		expect(shouldAutoBackgroundLongOperation(
			'./chatterbox-env-20260927/bin/python generate_sonji_laugh.py --text "selam" --out /tmp/a.wav',
		)).toBe(true);
		expect(shouldAutoBackgroundLongOperation(
			'cd ~/.svelka/sonji-ft && ./chatterbox-env-20260927/bin/python generate_sonji_emotions.py --text "selam"',
		)).toBe(true);
		expect(shouldAutoBackgroundLongOperation("python3 arbitrary_script.py")).toBe(false);
	});

	it("keeps arbitrary Docker chains and short inspection commands foreground", () => {
		expect(shouldAutoBackgroundLongOperation("docker ps")).toBe(false);
		expect(shouldAutoBackgroundLongOperation("docker images")).toBe(false);
		expect(shouldAutoBackgroundLongOperation("docker pull image && ./deploy-production")).toBe(false);
		expect(shouldAutoBackgroundLongOperation("docker build . | tee /tmp/build.log")).toBe(false);
		expect(shouldAutoBackgroundLongOperation("docker pull $(cat image.txt)")).toBe(false);
	});

	it("can be disabled globally", () => {
		process.env.SVELKA_AUTO_BACKGROUND_WAITS = "off";
		expect(shouldAutoBackgroundWait("sleep 240; echo done")).toBe(false);
		expect(shouldAutoBackgroundLongOperation("docker pull image:latest")).toBe(false);
	});

	it("returns immediately with a background handle", async () => {
		const started = performance.now();
		const result = await bashTool.execute({ command: "sleep 30; echo done" }, ctx());
		expect(performance.now() - started).toBeLessThan(1500);
		expect(result.content).toContain("auto-detached");
		const id = /background process (\S+)/.exec(result.content)?.[1];
		expect(id).toBeTruthy();
		if (id) kill(id);
	});
});
