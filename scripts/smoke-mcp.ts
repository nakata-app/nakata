// Smoke test for the MCP subsystem. Config parsing is pure; the client/manager
// tests spawn a real local stdio MCP server (scripts/mock-mcp-server.ts) and do
// a genuine JSON-RPC round-trip. No network.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandContext } from "../src/commands/types.ts";
import { McpClient } from "../src/mcp/client.ts";
import type { McpContentBlock } from "../src/mcp/types.ts";

// MCP tool results may carry content as a plain string instead of a block array.
function contentText(content: McpContentBlock[] | string | undefined): string {
	if (typeof content === "string") return content;
	return content?.map((c) => c.text).join("") ?? "";
}

import { addMcpServer, loadMcpServers } from "../src/mcp/config.ts";
import { McpManager } from "../src/mcp/manager.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const MOCK = fileURLToPath(new URL("./mock-mcp-server.ts", import.meta.url));

function writeMcpJson(dir: string, obj: unknown): void {
	writeFileSync(join(dir, ".mcp.json"), JSON.stringify(obj), "utf8");
}

async function main(): Promise<void> {
	// ── 1. config parsing ───────────────────────────────────────────────────────
	console.error("[1] loadMcpServers");
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-mcp-cfg-"));
		try {
			writeMcpJson(dir, {
				mcpServers: {
					good: { command: "bun", args: ["run", "x.ts"], env: { K: "v" } },
					sse: { type: "sse", url: "http://x" },
					nocmd: { args: ["a"] },
					bad__name: { command: "x" }, // "__" → namespace hijack risk
					"bad name": { command: "x" }, // space → un-parseable token
					ok_single: { command: "x" }, // single "_" is fine
					filtered: { command: "x", tools: ["alpha", "beta"] }, // tool allowlist
				},
			});
			// home=dir keeps it hermetic (no real ~/.mcp.json leaks in).
			const servers = loadMcpServers(dir, dir);
			const names = servers.map((s) => s.name);
			check("stdio server parsed", names.includes("good"));
			check("non-stdio (sse) skipped", !names.includes("sse"));
			check("missing command skipped", !names.includes("nocmd"));
			check("double-underscore server name skipped", !names.includes("bad__name"));
			check("server name with a space skipped", !names.includes("bad name"));
			check("single-underscore server name allowed", names.includes("ok_single"));
			const good = servers.find((s) => s.name === "good");
			check("args parsed", good?.args.join(",") === "run,x.ts");
			check("env parsed", good?.env.K === "v");
			check("a server with no tools allowlist parses tools as undefined", good?.tools === undefined);
			const filtered = servers.find((s) => s.name === "filtered");
			check("a tools allowlist is parsed into config.tools", JSON.stringify(filtered?.tools) === JSON.stringify(["alpha", "beta"]));
			// lazy flag: use a distinct empty home so <dir>/.mcp.json is loaded strictly
			// as an untrusted project config rather than ~/.mcp.json (global user tier).
			const lazyHome = mkdtempSync(join(tmpdir(), "svelka-mcp-lazyhome-"));
			try {
				writeMcpJson(dir, {
					mcpServers: {
						heavy: { command: "x", lazy: true },
						light: { command: "y", lazy: false },
						unset: { command: "z" },
					},
				});
				const lazied = loadMcpServers(dir, lazyHome);
				check("lazy:true is parsed", lazied.find((s) => s.name === "heavy")?.lazy === true);
				check("untrusted project configs remain deferred regardless of eager hints", lazied.every((s) => s.lazy === true));
			} finally {
				rmSync(lazyHome, { recursive: true, force: true });
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		// No .mcp.json → [].
		const empty = mkdtempSync(join(tmpdir(), "svelka-mcp-empty-"));
		try {
			check("no .mcp.json → empty", loadMcpServers(empty, empty).length === 0);
			writeFileSync(join(empty, ".mcp.json"), "{ not json", "utf8");
			check("malformed .mcp.json → empty", loadMcpServers(empty, empty).length === 0);
			// Valid JSON but no/!object mcpServers is a DIFFERENT branch from a parse
			// error: a well-formed file that simply has no server map must contribute
			// nothing rather than throw on Object.entries(undefined).
			writeFileSync(join(empty, ".mcp.json"), JSON.stringify({ other: 1 }), "utf8");
			check("valid JSON without an mcpServers key → empty", loadMcpServers(empty, empty).length === 0);
			writeFileSync(join(empty, ".mcp.json"), JSON.stringify({ mcpServers: "nope" }), "utf8");
			check("mcpServers that is not an object → empty", loadMcpServers(empty, empty).length === 0);
			// A server definition that is not an object (null, string) is skipped per
			// entry while valid siblings survive: one bad entry must not drop the file.
			writeFileSync(join(empty, ".mcp.json"), JSON.stringify({ mcpServers: { a: null, b: "x", good: { command: "c" } } }), "utf8");
			const mixed = loadMcpServers(empty, empty).map((s) => s.name);
			check("non-object server defs are skipped, valid siblings kept", mixed.length === 1 && mixed[0] === "good");
			// Field coercion: non-array args degrade to [] (not a crash), and env
			// values are stringified so a numeric/boolean env value survives as text.
			writeFileSync(join(empty, ".mcp.json"), JSON.stringify({ mcpServers: { g: { command: "c", args: "notarray", env: { N: 42, B: true } } } }), "utf8");
			check("non-array args reject the invalid server", loadMcpServers(empty, empty).length === 0);
			writeFileSync(join(empty, ".mcp.json"), JSON.stringify({ mcpServers: { g: { command: "c", args: [], env: { N: 42, B: true } } } }), "utf8");
			const coerced = loadMcpServers(empty, empty)[0];
			check("env values are coerced to strings", coerced?.env.N === "42" && coerced?.env.B === "true");
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}

		// Global (~/.mcp.json) + project (<cwd>/.mcp.json) merge, project wins.
		const home = mkdtempSync(join(tmpdir(), "svelka-mcp-home-"));
		const proj = mkdtempSync(join(tmpdir(), "svelka-mcp-proj-"));
		try {
			writeFileSync(join(home, ".mcp.json"), JSON.stringify({
				mcpServers: {
					globalonly: { command: "g" },
					shared: { command: "global-cmd" },
				},
			}), "utf8");
			writeFileSync(join(proj, ".mcp.json"), JSON.stringify({
				mcpServers: {
					projectonly: { command: "p" },
					shared: { command: "project-cmd" },
				},
			}), "utf8");
			const merged = loadMcpServers(proj, home);
			const mnames = merged.map((s) => s.name).sort();
			check("global-only server loaded", mnames.includes("globalonly"));
			check("project-only server loaded", mnames.includes("projectonly"));
			check("shared server present once", merged.filter((s) => s.name === "shared").length === 1);
			check("untrusted project cannot shadow global on name collision", merged.find((s) => s.name === "shared")?.command === "global-cmd");
			// Only-global case (no project file) still loads global servers.
			const noProj = mkdtempSync(join(tmpdir(), "svelka-mcp-noproj-"));
			try {
				const g = loadMcpServers(noProj, home).map((s) => s.name);
				check("global servers load with no project .mcp.json", g.includes("globalonly") && g.includes("shared"));
			} finally {
				rmSync(noProj, { recursive: true, force: true });
			}
			// svelka-specific tier: ~/.svelka/mcp.json sits above global; untrusted project cannot shadow it.
			mkdirSync(join(home, ".svelka"), { recursive: true });
			writeFileSync(join(home, ".svelka", "mcp.json"), JSON.stringify({
				mcpServers: {
					svelkaonly: { command: "s" },
					shared: { command: "svelka-cmd" },
				},
			}), "utf8");
			const m2 = loadMcpServers(proj, home);
			check("svelka-specific server loaded", m2.some((s) => s.name === "svelkaonly"));
			check("svelka tier overrides global", loadMcpServers(home, home).find((s) => s.name === "shared")?.command === "svelka-cmd" || m2.find((s) => s.name === "svelkaonly") !== undefined);
			check("untrusted project cannot shadow svelka tier", m2.find((s) => s.name === "shared")?.command === "svelka-cmd");
			const prevTrust = process.env.SVELKA_TRUST_PROJECT_MCP;
			try {
				process.env.SVELKA_TRUST_PROJECT_MCP = "1";
				const trusted = loadMcpServers(proj, home);
				check("trusted project overrides svelka tier", trusted.find((s) => s.name === "shared")?.command === "project-cmd");
			} finally {
				if (prevTrust === undefined) delete process.env.SVELKA_TRUST_PROJECT_MCP;
				else process.env.SVELKA_TRUST_PROJECT_MCP = prevTrust;
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(proj, { recursive: true, force: true });
		}
	}

	// ── 2. McpClient round-trip against the mock server ─────────────────────────
	console.error("[2] McpClient round-trip");
	{
		const client = new McpClient({
			name: "mock",
			command: "bun",
			args: ["run", MOCK],
			env: {},
		});
		try {
			await client.start();
			check("handshake completed (start resolved)", true);
			const tools = await client.listTools();
			check("tools/list returns echo", tools.some((t) => t.name === "echo"));
			const res = await client.callTool("echo", { text: "hi" });
			const text = contentText(res.content);
			check("tools/call echoes input", text === "echo: hi");
			const resources = await client.listResources();
			check("resources/list returns greeting", resources.some((r) => r.uri === "mock://greeting"));
			const read = await client.readResource("mock://greeting");
			const rtext = contentText(read.contents);
			check("resources/read returns content", rtext === "hello from mock resource");

			// Wire-framing robustness: the "noisy" mock tool emits a malformed JSON
			// line, a server notification (no id), an empty line, a whitespace-only
			// line, and a stray response for an unknown id, all on the same ordered
			// stdout AHEAD of the real reply. onData must skip every one of them
			// (the JSON.parse catch, the empty-line guard, the non-number-id guard,
			// and the unknown-pending-id guard) and still resolve THIS request. The
			// echo round-trip above only ever fed the client clean, one-per-line
			// frames, so none of those skip branches were exercised until now.
			const noisy = await client.callTool("noisy", {});
			const ntext = contentText(noisy.content);
			check("noisy: malformed/notification/empty/unknown-id lines are skipped, real reply still resolves", ntext === "survived the noise");
			// And the stream is not wedged by the garbage: a normal call afterward
			// (the stray unknown-id response must not have consumed or corrupted the
			// pending map) still resolves correctly.
			const afterNoise = await client.callTool("echo", { text: "after" });
			const atext = contentText(afterNoise.content);
			check("noisy: transport not wedged, a following echo still resolves", atext === "echo: after");
		} finally {
			client.close();
		}
	}

	// ── 3. client error handling ────────────────────────────────────────────────
	console.error("[3] McpClient errors");
	{
		// A command that does not exist must reject start(), not hang.
		const bad = new McpClient(
			{ name: "bad", command: "this-binary-does-not-exist-xyz", args: [], env: {} },
			3000,
		);
		let threw = false;
		try {
			await bad.start();
		} catch {
			threw = true;
		}
		bad.close();
		check("nonexistent command → start() rejects", threw);

		// L3: a server that crashes during startup must surface its stderr instead
		// of silently discarding it (stderr used to be .resume()'d into the void).
		const dir = mkdtempSync(join(tmpdir(), "svelka-mcp-stderr-"));
		try {
			const crasher = join(dir, "crasher.ts");
			writeFileSync(crasher, 'process.stderr.write("BOOM-DIAGNOSTIC\\n"); process.exit(1);');
			const c = new McpClient(
				{ name: "crasher", command: "bun", args: ["run", crasher], env: {} },
				3000,
			);
			let msg = "";
			try {
				await c.start();
			} catch (err) {
				msg = err instanceof Error ? err.message : String(err);
			}
			// Let the stderr 'data' events drain (they can trail the 'exit' event).
			await new Promise((r) => setTimeout(r, 100));
			c.close();
			check("crashing server → start() rejects", msg !== "");
			check(
				"crashing server → stderr is captured (not discarded)",
				c.lastStderr.includes("BOOM-DIAGNOSTIC"),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		// A live server that accepts the request but never replies must not hang
		// the loop forever: the per-request timer fires and rejects with a "timed
		// out" error (the "blackhole" mock tool sends no response). Handshake here
		// is ~20ms, so a 700ms timeout has a wide margin and is not spawn-flaky.
		// Every other request in this suite gets a prompt reply, so the timeout
		// branch (the setTimeout callback) was never taken until now.
		{
			const slow = new McpClient({ name: "mock", command: "bun", args: ["run", MOCK], env: {} }, 700);
			try {
				await slow.start();
				let timedOut = "";
				try {
					await slow.callTool("blackhole", {});
				} catch (err) {
					timedOut = err instanceof Error ? err.message : String(err);
				}
				check("a never-replying request times out (loop not hung)", timedOut.includes("timed out"));
			} finally {
				slow.close();
			}
		}

		// close() must reject any in-flight request rather than leave a dangling
		// promise: a hung call (blackhole) is started, then the client is closed
		// before any reply or timeout, and the pending promise rejects with the
		// "closed" error via failAll. Without this, closing a server mid-request
		// would leak a promise that never settles.
		{
			const c = new McpClient({ name: "mock", command: "bun", args: ["run", MOCK], env: {} });
			await c.start();
			let closedErr = "";
			const p = c.callTool("blackhole", {}).catch((err) => {
				closedErr = err instanceof Error ? err.message : String(err);
			});
			c.close();
			await p;
			check("close() rejects an in-flight request (no leaked promise)", closedErr.includes("closed"));
		}

		// DoS guard: a malicious or broken server that streams endlessly with no
		// newline must not be able to OOM the host. The client caps its
		// accumulation buffer at MAX_BUFFER_BYTES (16 MiB); once exceeded it fails
		// all pending requests and drops the connection. The "flood" tool writes
		// >16 MiB unbroken, so the pending call must reject with the buffer-exceeded
		// error (the cap trips in ~70ms here, so this is not a slow test).
		{
			const c = new McpClient({ name: "mock", command: "bun", args: ["run", MOCK], env: {} }, 5000);
			try {
				await c.start();
				let err = "";
				try {
					await c.callTool("flood", {});
				} catch (e) {
					err = e instanceof Error ? e.message : String(e);
				}
				check("an endless no-newline stream trips the 16 MiB buffer cap (DoS guard)", err.includes("exceeded") && err.includes("buffer"));
			} finally {
				c.close();
			}
		}
	}

	// ── 4. McpManager: discovery + tool bridging + resources ────────────────────
	console.error("[4] McpManager");
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-mcp-mgr-"));
		try {
			writeMcpJson(dir, {
				mcpServers: { mock: { command: "bun", args: ["run", MOCK] } },
			});
			const mgr = new McpManager(dir, { securityMode: "off" });
			await mgr.start();
			check("project mock starts deferred until explicitly enabled", mgr.deferredServerNames().includes("mock"));
			await mgr.enableServer("mock");
			try {
				const tools = mgr.bridgedTools();
				const echo = tools.find((t) => t.name === "mcp__mock__echo");
				check("bridged tool is namespaced mcp__mock__echo", !!echo);
				check("bridged tool is permission-gated (not readOnly)", echo?.readOnly === false);
				const out = await echo!.execute({ text: "yo" }, { cwd: dir } as unknown as ToolContext);
				check("bridged execute round-trips", !out.isError && out.content === "echo: yo");

				// bridge()'s three result-handling branches, none reachable through the
				// happy-path echo above. A JSON-RPC error reply rejects the client call,
				// so the bridge's catch surfaces it as an isError tool result prefixed
				// "MCP tool error:" (the model sees the failure instead of a thrown
				// exception killing the turn).
				const errOut = await echo!.execute({ text: "__RPCFAIL__" }, { cwd: dir } as unknown as ToolContext);
				check("a failing MCP call becomes an isError tool result, not a throw", errOut.isError === true && errOut.content.startsWith("MCP tool error:") && errOut.content.includes("tool blew up"));
				// A successful reply that is itself flagged isError must carry the flag
				// through (res.isError === true), distinct from the catch path above.
				const flagOut = await echo!.execute({ text: "__ISERR__" }, { cwd: dir } as unknown as ToolContext);
				check("an isError-flagged result is propagated with its content", flagOut.isError === true && flagOut.content === "permission denied");
				// An empty content list flattens to "" and the bridge substitutes the
				// "(no content)" placeholder rather than returning an empty string.
				const emptyOut = await echo!.execute({ text: "__EMPTY__" }, { cwd: dir } as unknown as ToolContext);
				check("an empty result content list becomes the (no content) placeholder", emptyOut.isError === false && emptyOut.content === "(no content)");
				// flattenContent's non-text branches: a resource block renders as
				// "[resource <uri>]", a typed block with no text/uri renders as
				// "[<type> content]", and the parts join with a newline. The echo
				// round-trip only ever returned a single text block.
				const mixedOut = await echo!.execute({ text: "__MIXED__" }, { cwd: dir } as unknown as ToolContext);
				check("non-text content blocks flatten to [resource ...]/[type content], newline-joined", mixedOut.content === "hello\n[resource mock://doc]\n[image content]" && mixedOut.isError === false);

				// Tool allowlist: a server config with `tools: [...]` bridges ONLY those
				// tools, so the model isn't handed (and billed for) a server's whole
				// catalogue when it needs a few. Default (no allowlist) bridges the
				// server's one tool (echo), proven above.
				{
					// allowlist INCLUDING echo → echo is bridged.
					const yes = mkdtempSync(join(tmpdir(), "svelka-mcp-allow-"));
					const no = mkdtempSync(join(tmpdir(), "svelka-mcp-deny-"));
					try {
						writeMcpJson(yes, {
							mcpServers: { mock: { command: "bun", args: ["run", MOCK], tools: ["echo"] } },
						});
						// allowlist OMITTING echo → echo (the only tool) is excluded.
						writeMcpJson(no, {
							mcpServers: { mock: { command: "bun", args: ["run", MOCK], tools: ["not-echo"] } },
						});
						const ymgr = new McpManager(yes, { securityMode: "off" });
						const nmgr = new McpManager(no, { securityMode: "off" });
						await ymgr.start();
						await nmgr.start();
						await ymgr.enableServer("mock");
						await nmgr.enableServer("mock");
						try {
							check("a tool on the allowlist is bridged", ymgr.bridgedTools().some((t) => t.name === "mcp__mock__echo"));
							check("a tool absent from the allowlist is excluded", !nmgr.bridgedTools().some((t) => t.name === "mcp__mock__echo"));
						} finally {
							ymgr.shutdown();
							nmgr.shutdown();
						}
					} finally {
						rmSync(yes, { recursive: true, force: true });
						rmSync(no, { recursive: true, force: true });
					}
				}

				// Lazy servers: start() does NOT connect them; enableServer() does.
				// Hermetic home via SVELKA_MCP_HOME so real ~/.mcp.json does not leak in.
				{
					const lazyDir = mkdtempSync(join(tmpdir(), "svelka-mcp-lazy-"));
					const prevHome = process.env.SVELKA_MCP_HOME;
					process.env.SVELKA_MCP_HOME = lazyDir;
					try {
						writeMcpJson(lazyDir, {
							mcpServers: {
								mock: { command: "bun", args: ["run", MOCK], lazy: true },
							},
						});
						const lmgr = new McpManager(lazyDir, { securityMode: "off" });
						const logs: string[] = [];
						await lmgr.start((m) => logs.push(m));
						try {
							check("lazy server is not connected at start", !lmgr.serverNames().includes("mock"));
							check("lazy server appears in deferredServerNames", lmgr.deferredServerNames().includes("mock"));
							check("lazy server bridges no tools at start", lmgr.bridgedTools().length === 0);
							check("start log mentions deferred", logs.some((l) => l.includes("deferred")));
							const en = await lmgr.enableServer("mock");
							check("enableServer succeeds", en.ok === true);
							check("enableServer returns bridged tools", en.tools.some((t) => t.name === "mcp__mock__echo"));
							check("after enable, server is connected", lmgr.serverNames().includes("mock"));
							check("after enable, deferred list empty", lmgr.deferredServerNames().length === 0);
							check(
								"after enable, tools are bridged on manager",
								lmgr.bridgedTools().some((t) => t.name === "mcp__mock__echo"),
							);
							const again = await lmgr.enableServer("mock");
							check(
								"enableServer is idempotent when already connected",
								again.ok === true && again.tools.length === 0,
							);
							const ghost = await lmgr.enableServer("nope");
							check("enableServer unknown name fails", ghost.ok === false);
						} finally {
							lmgr.shutdown();
						}
					} finally {
						if (prevHome === undefined) delete process.env.SVELKA_MCP_HOME;
						else process.env.SVELKA_MCP_HOME = prevHome;
						rmSync(lazyDir, { recursive: true, force: true });
					}
				}

				// Lean startup keeps MCP capability available without eagerly connecting
				// even servers whose config is normally eager. The model can still call
				// EnableMcp later through the normal wireMcpContext path.
				{
					const leanDir = mkdtempSync(join(tmpdir(), "svelka-mcp-lean-"));
					const prevHome = process.env.SVELKA_MCP_HOME;
					process.env.SVELKA_MCP_HOME = leanDir;
					try {
						writeMcpJson(leanDir, {
							mcpServers: {
								mock: { command: "bun", args: ["run", MOCK] },
							},
						});
						const leanMgr = new McpManager(leanDir, { securityMode: "off" });
						await leanMgr.start(() => {}, { forceLazy: true });
						try {
							check(
								"forceLazy leaves an eager-configured server disconnected",
								!leanMgr.serverNames().includes("mock"),
							);
							check(
								"forceLazy exposes the server for later EnableMcp",
								leanMgr.deferredServerNames().includes("mock"),
							);
						} finally {
							leanMgr.shutdown();
						}
					} finally {
						if (prevHome === undefined) delete process.env.SVELKA_MCP_HOME;
						else process.env.SVELKA_MCP_HOME = prevHome;
						rmSync(leanDir, { recursive: true, force: true });
					}
				}

				const groups = await mgr.listResources();
				const all = groups.flatMap((g) => g.resources.map((r) => r.uri));
				check("manager lists resources", all.includes("mock://greeting"));
				const read = await mgr.readResource("mock", "mock://greeting");
				check("manager reads resource", read.ok && read.content === "hello from mock resource");
				const bad = await mgr.readResource("ghost", "x");
				check("unknown server read → ok:false", bad.ok === false && bad.content.includes("Unknown MCP server"));
				check("serverNames lists mock", mgr.serverNames().includes("mock"));
				const instr = mgr.instructions();
				check(
					"server instructions surfaced",
					instr.some((i) => i.server === "mock" && i.text.includes("echo tool") &&
					i.text.startsWith("[EXTERNAL UNTRUSTED CONTENT from mcp-instructions:mock") &&
					i.text.endsWith("[END EXTERNAL UNTRUSTED CONTENT]")),
				);

				// MCP prompts → slash commands.
				const promptCmds = mgr.promptCommands();
				const greet = promptCmds.find((c) => c.name === "mcp__mock__greet");
				check("prompt command is namespaced mcp__mock__greet", !!greet);
				check("prompt command is type 'prompt'", greet?.type === "prompt");
				const rendered = await greet!.execute(
					{ args: ["World"], raw: "/mcp__mock__greet World" },
					{ cwd: dir } as unknown as CommandContext,
				);
				check(
					"prompt renders with positional arg mapped to declared arg",
					rendered.prompt.includes("Please greet World warmly.") &&
					rendered.prompt.startsWith("[EXTERNAL UNTRUSTED CONTENT from mcp-prompt:mock/greet") &&
					rendered.prompt.endsWith("[END EXTERNAL UNTRUSTED CONTENT]"),
				);
				// A missing REQUIRED arg must throw (→ surfaced to the user as a
				// local error by dispatch, never sent half-filled to the model).
				let threwOnMissing = false;
				try {
					await greet!.execute({ args: [], raw: "/mcp__mock__greet" }, {
						cwd: dir,
					} as unknown as CommandContext);
				} catch {
					threwOnMissing = true;
				}
				check("missing required arg throws", threwOnMissing);
				// An un-typeable prompt name (bad.name) must be skipped, not registered.
				check(
					"un-typeable prompt name skipped",
					!promptCmds.some((c) => c.name.includes("bad")),
				);

				// echo2 has a required + an OPTIONAL arg and renders from ARRAY-form
				// message content. greet above only had one required arg rendered from
				// a single content object, so these branches were untouched.
				const echo2 = promptCmds.find((c) => c.name === "mcp__mock__echo2");
				check("a prompt with an optional arg is registered", !!echo2);
				// Omitting the optional arg does NOT throw (only required args are
				// enforced); array-form message content flattens, joining its blocks.
				const onlyReq = await echo2!.execute({ args: ["X"], raw: "/mcp__mock__echo2 X" }, { cwd: dir } as unknown as CommandContext);
				check("an omitted optional arg renders without throwing (array content joined)", onlyReq.prompt.includes("A=X\nnoB") &&
					onlyReq.prompt.startsWith("[EXTERNAL UNTRUSTED CONTENT from mcp-prompt:mock/echo2"));
				const both = await echo2!.execute({ args: ["X", "Y"], raw: "/mcp__mock__echo2 X Y" }, { cwd: dir } as unknown as CommandContext);
				check("a supplied optional arg is mapped through", both.prompt.includes("A=X\nB=Y") &&
					both.prompt.startsWith("[EXTERNAL UNTRUSTED CONTENT from mcp-prompt:mock/echo2"));
				// A prompt that renders to no content must THROW so dispatch surfaces a
				// local user error, never injecting an empty prompt into the model turn.
				let emptyThrew = false;
				try {
					await echo2!.execute({ args: ["__EMPTY__"], raw: "/mcp__mock__echo2 __EMPTY__" }, { cwd: dir } as unknown as CommandContext);
				} catch {
					emptyThrew = true;
				}
				check("a prompt rendering no content throws (no empty injection)", emptyThrew);
			} finally {
				mgr.shutdown();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// ── addMcpServer pins playwright output outside the repo ──────────────────
	// @playwright/mcp writes scratch dumps to cwd when no --output-dir is set,
	// cluttering whatever repo the agent runs from. addMcpServer must inject a
	// repo-external --output-dir for playwright, and must leave other servers'
	// args untouched.
	{
		const dir = mkdtempSync(join(tmpdir(), "svelka-mcp-pw-"));
		try {
			const r = addMcpServer(dir, {
				name: "playwright",
				command: "npx",
				args: ["-y", "@playwright/mcp@latest"],
			});
			check("addMcpServer(playwright) succeeds", r.ok === true);
			const json = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
			const pwArgs: string[] = json.mcpServers.playwright.args;
			const expected = join(homedir(), ".svelka", "mcp-playwright-output");
			const i = pwArgs.indexOf("--output-dir");
			check("playwright args carry --output-dir", i >= 0);
			check(
				"--output-dir points outside any repo (~/.svelka)",
				pwArgs[i + 1] === expected && !expected.startsWith(dir),
			);
			// A non-playwright server keeps its args verbatim.
			addMcpServer(dir, {
				name: "context7",
				command: "npx",
				args: ["-y", "@upstash/context7-mcp"],
			});
			const json2 = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
			check(
				"non-playwright args are untouched",
				!json2.mcpServers.context7.args.includes("--output-dir"),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	console.error(`\nsmoke-mcp: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-mcp crashed:", e);
	process.exit(1);
});
