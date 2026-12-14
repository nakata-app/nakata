import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBAGENT_ORCHESTRATION_TOOLS } from "../agent/subagent-policy.ts";
import {
	redTeamWebAuditTool,
	redTeamWebExploitProofTool,
} from "./redteam-web.ts";
import type { ToolContext } from "./types.ts";

function ctx(cwd: string): ToolContext {
	return {
		cwd,
		env: {},
		readFileState: new Map(),
	};
}

describe("authorized web red-team model tools", () => {
	test("requires explicit authorization and an exact origin", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-auth-"));
		try {
			const unauthorized = await redTeamWebExploitProofTool.execute({
				target: "http://127.0.0.1:1234/",
				authorizedOrigin: "http://127.0.0.1:1234",
				authorized: false,
			}, ctx(cwd));
			expect(unauthorized.isError).toBe(true);
			expect(unauthorized.content).toContain("authorized=true");

			const mismatch = await redTeamWebAuditTool.execute({
				target: "http://127.0.0.1:1234/",
				authorizedOrigin: "http://127.0.0.1:9999",
				authorized: true,
			}, ctx(cwd));
			expect(mismatch.isError).toBe(true);
			expect(mismatch.content).toContain("exactly match");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("remote exploit proof requires a separate explicit opt-in", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-remote-gate-"));
		try {
			const result = await redTeamWebExploitProofTool.execute({
				target: "https://93.184.216.34/",
				authorizedOrigin: "https://93.184.216.34",
				authorized: true,
				techniques: ["xss-reflection"],
				parameters: ["q"],
			}, ctx(cwd));
			expect(result.isError).toBe(true);
			expect(result.content).toMatch(/allowRemoteExploit/i);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("exploit-proof tool performs a bounded owned-target proof and persists evidence", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				const q = url.searchParams.get("q");
				return new Response(q === null ? "baseline" : `echo:${q}`);
			},
		});
		const port = server.port;
		if (port === undefined) throw new Error("test server did not bind");
		const origin = `http://127.0.0.1:${port}`;
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-run-"));
		try {
			const result = await redTeamWebExploitProofTool.execute({
				target: `${origin}/`,
				authorizedOrigin: origin,
				authorized: true,
				techniques: ["xss-reflection"],
				parameters: ["q"],
			}, ctx(cwd));
			expect(result.isError).not.toBe(true);
			const summary = JSON.parse(result.content) as {
				requests: number;
				findings: Array<{ technique: string }>;
				reportPath: string;
			};
			expect(summary.requests).toBe(3);
			expect(summary.findings.map((finding) => finding.technique)).toEqual(["xss-reflection"]);
			expect(existsSync(summary.reportPath)).toBe(true);
			const report = JSON.parse(readFileSync(summary.reportPath, "utf8")) as {
				findings: Array<{ technique: string }>;
			};
			expect(report.findings[0]?.technique).toBe("xss-reflection");
		} finally {
			server.stop(true);
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 10_000);

	test("adaptive learning escalates SSTI only through a pre-authorized fixed-canary proof", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				const q = url.searchParams.get("q");
				if (q === null) return new Response("baseline");
				if (q === "{{7*7}}") return new Response("49");
				if (q === "{{8*8}}") return new Response("64");
				const match = q.match(/^;printf '((?:\\[0-7]{3})+)';$/);
				if (!match) return new Response("rejected", { status: 400 });
				const chunks = match[1]?.match(/\\[0-7]{3}/g) ?? [];
				const marker = chunks.map((chunk) => String.fromCharCode(Number.parseInt(chunk.slice(1), 8))).join("");
				return new Response(`executed:${marker}`);
			},
		});
		const port = server.port;
		if (port === undefined) throw new Error("test server did not bind");
		const origin = `http://127.0.0.1:${port}`;
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-adaptive-"));
		try {
			const result = await redTeamWebExploitProofTool.execute({
				target: `${origin}/`,
				authorizedOrigin: origin,
				authorized: true,
				allowCommandExecutionProof: true,
				techniques: ["ssti-arithmetic"],
				parameters: ["q"],
			}, ctx(cwd));
			expect(result.isError).not.toBe(true);
			const summary = JSON.parse(result.content) as {
				adaptive: {
					nextTechnique: string | null;
					memoryPath: string;
					escalation: { technique: string; findings: number; reportPath: string } | null;
				};
			};
			expect(summary.adaptive.nextTechnique).toBe("command-exec-proof");
			expect(summary.adaptive.escalation?.technique).toBe("command-exec-proof");
			expect(summary.adaptive.escalation?.findings).toBe(1);
			expect(existsSync(summary.adaptive.memoryPath)).toBe(true);
			expect(existsSync(summary.adaptive.escalation?.reportPath ?? "")).toBe(true);
		} finally {
			server.stop(true);
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 10_000);

	test("command-exec technique stays blocked without its separate opt-in", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-rce-gate-"));
		try {
			const result = await redTeamWebExploitProofTool.execute({
				target: "http://127.0.0.1:1/",
				authorizedOrigin: "http://127.0.0.1:1",
				authorized: true,
				techniques: ["command-exec-proof"],
				parameters: ["cmd"],
			}, ctx(cwd));
			expect(result.isError).toBe(true);
			expect(result.content).toMatch(/allowCommandExecutionProof/i);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	test("command-exec proof runs only with explicit opt-in and persists fixed-canary evidence", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				const url = new URL(req.url);
				const command = url.searchParams.get("cmd");
				if (command === null) return new Response("baseline");

				const prefix = ";printf '";
				const suffix = "';";
				const encoded = command.startsWith(prefix) && command.endsWith(suffix)
					? command.slice(prefix.length, -suffix.length)
					: "";
				if (!/^(?:\\[0-7]{3})+$/.test(encoded)) return new Response("rejected", { status: 400 });

				const chunks = encoded.match(/\\[0-7]{3}/g) ?? [];
				const marker = chunks.map((chunk) => String.fromCharCode(Number.parseInt(chunk.slice(1), 8))).join("");
				return new Response(`executed:${marker}`);
			},
		});
		const port = server.port;
		if (port === undefined) throw new Error("test server did not bind");
		const origin = `http://127.0.0.1:${port}`;
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-rce-run-"));
		try {
			const result = await redTeamWebExploitProofTool.execute({
				target: `${origin}/`,
				authorizedOrigin: origin,
				authorized: true,
				allowCommandExecutionProof: true,
				techniques: ["command-exec-proof"],
				parameters: ["cmd"],
			}, ctx(cwd));
			expect(result.isError).not.toBe(true);
			const summary = JSON.parse(result.content) as {
				requests: number;
				findings: Array<{ technique: string; title: string }>;
				reportPath: string;
			};
			expect(summary.requests).toBe(3);
			expect(summary.findings).toHaveLength(1);
			expect(summary.findings[0]?.technique).toBe("command-exec-proof");
			expect(summary.findings[0]?.title).toContain("command execution");
			expect(existsSync(summary.reportPath)).toBe(true);
		} finally {
			server.stop(true);
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 10_000);

	test("command-exec proof stays behind a separate opt-in and reaches the owned lab path", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const url = new URL(req.url);
				const command = url.searchParams.get("cmd");
				if (command === null) return new Response("baseline");
				const prefix = ";printf '";
				const suffix = "';";
				const encoded = command.startsWith(prefix) && command.endsWith(suffix)
					? command.slice(prefix.length, -suffix.length)
					: "";
				if (!/^(?:\\[0-7]{3})+$/.test(encoded)) return new Response("rejected", { status: 400 });
				const child = Bun.spawn(["/bin/sh", "-c", `printf "prefix:"${command}`], {
					stdout: "pipe",
					stderr: "pipe",
				});
				const output = await new Response(child.stdout).text();
				const exitCode = await child.exited;
				return new Response(output, { status: exitCode === 0 ? 200 : 500 });
			},
		});
		const port = server.port;
		if (port === undefined) throw new Error("test server did not bind");
		const origin = `http://127.0.0.1:${port}`;
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-rce-"));
		try {
			const blocked = await redTeamWebExploitProofTool.execute({
				target: `${origin}/`,
				authorizedOrigin: origin,
				authorized: true,
				techniques: ["command-exec-proof"],
				parameters: ["cmd"],
			}, ctx(cwd));
			expect(blocked.isError).toBe(true);
			expect(blocked.content).toContain("allowCommandExecutionProof");

			const allowed = await redTeamWebExploitProofTool.execute({
				target: `${origin}/`,
				authorizedOrigin: origin,
				authorized: true,
				allowCommandExecutionProof: true,
				techniques: ["command-exec-proof"],
				parameters: ["cmd"],
			}, ctx(cwd));
			expect(allowed.isError).not.toBe(true);
			const summary = JSON.parse(allowed.content) as {
				requests: number;
				findings: Array<{ technique: string; title: string }>;
			};
			expect(summary.requests).toBe(3);
			expect(summary.findings).toHaveLength(1);
			expect(summary.findings[0]?.technique).toBe("command-exec-proof");
		} finally {
			server.stop(true);
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 30_000);

	test("global kill switch fails closed through the model tool", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "redteam-web-tool-kill-"));
		const previous = process.env.REDTEAM_KILL_SWITCH;
		process.env.REDTEAM_KILL_SWITCH = "1";
		try {
			const result = await redTeamWebAuditTool.execute({
				target: "http://127.0.0.1:1/",
				authorizedOrigin: "http://127.0.0.1:1",
				authorized: true,
			}, ctx(cwd));
			expect(result.isError).toBe(true);
			expect(result.content).toMatch(/kill switch/i);
		} finally {
			if (previous === undefined) delete process.env.REDTEAM_KILL_SWITCH;
			else process.env.REDTEAM_KILL_SWITCH = previous;
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("privileged web red-team tools are excluded from delegated agents", () => {
		expect(SUBAGENT_ORCHESTRATION_TOOLS.has("RedTeamWebAudit")).toBe(true);
		expect(SUBAGENT_ORCHESTRATION_TOOLS.has("RedTeamWebExploitProof")).toBe(true);
	});
});
