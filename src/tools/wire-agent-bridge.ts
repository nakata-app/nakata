// Supervised external CLI adapter: complete JSON messages, serial work,
// correlated full-body replies, and owned process-tree teardown.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { WireListener, type WireMessage } from "./wire-listener.ts";
import { ensureRegisteredWireIdentity } from "./wire.ts";
import { resolveWireRelay } from "./wire-relay-config.ts";
import { registerLogicalPeerSession, unregisterLogicalPeerSession } from "./wire-logical-peer.ts";
import { sendDurable } from "./wire-outbox.ts";
import { isWireMessageAccepted } from "./wire-listener-singleton.ts";
import { NativeSessionAdapter } from "./wire-native-session.ts";

export function processBirth(pid: number): string {
 try { return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 1000 }).trim(); }
 catch { return ""; }
}
export function bridgeRecordPath(name: string, home = runtimeHome()): string {
 if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error("Invalid bridge name");
 return join(home, ".svelka", "wire-bridges", name + ".json");
}
export function stopOwnedBridge(name: string, home = runtimeHome()): boolean {
 const path = bridgeRecordPath(name, home);
 try {
  const record = JSON.parse(readFileSync(path, "utf8")) as { pid: number; processStart: string; name: string };
  if (record.name !== name || !record.processStart || processBirth(record.pid) !== record.processStart) return false;
  const command = execFileSync("ps", ["-p", String(record.pid), "-o", "command="], { encoding: "utf8", timeout: 1000 });
  if (!command.includes("--wire-agent-bridge")) return false;
  process.kill(record.pid, "SIGTERM");
  return true;
 } catch { return false; }
}

export interface CommandAnswer { text: string; failed: boolean }
export function runBridgeCommand(
 command: string, prompt: string, timeoutMs: number, signal?: AbortSignal,
): Promise<CommandAnswer> {
 if (!command.includes("{PROMPT}")) return Promise.reject(new Error("Command requires {PROMPT}"));
 return new Promise((resolve) => {
  const script = command.replaceAll("{PROMPT}", '"$NAKATA_WIRE_PROMPT"');
  let child: ChildProcess;
  let stdout = "", stderr = "", timeout = false, finished = false;
  const terminate = () => {
   try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch {}
  };
  const hardKill = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {} };
  let killer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => { timeout = true; terminate(); if (signal?.aborted) hardKill(); else killer = setTimeout(hardKill, 1000); };
  child = spawn("/bin/bash", ["-c", script], {
   detached: true, stdio: ["ignore", "pipe", "pipe"],
   env: { ...process.env, NAKATA_WIRE_PROMPT: prompt },
  });
  const timer = setTimeout(cancel, timeoutMs);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const finish = (code: number | null, error?: Error) => {
   if (finished) return; finished = true;
   clearTimeout(timer); if (killer) clearTimeout(killer);
   signal?.removeEventListener("abort", cancel);
   // A shell may exit before its descendants; never leave those running.
   hardKill();
   const failed = timeout || code !== 0 || Boolean(error) || !stdout.trim();
   resolve({ text: timeout ? "CLI request cancelled or timed out" :
    error?.message ?? (failed ? stderr.trim() || stdout.trim() || `CLI exited ${code} without an answer` : stdout.trim()), failed });
  };
  child.stdout!.setEncoding("utf8"); child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", (part: string) => {
   stdout += part; if (Buffer.byteLength(stdout) > 1_048_576) cancel();
  });
  child.stderr!.on("data", (part: string) => { stderr = (stderr + part).slice(-16_384); });
  child.once("error", (error) => finish(null, error));
  child.once("close", (code) => finish(code));
 });
}

export class HttpSessionAdapter {
 private readonly base: URL;
 private readonly pending = new Set<AbortController>();
 constructor(address: string, private readonly session: string, private readonly model?: string) {
  this.base = new URL(address);
  if (this.base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(this.base.hostname) || this.base.username || this.base.password) throw new Error("HTTP session requires a local HTTP server");
  if (!/^ses[A-Za-z0-9_-]+$/.test(session)) throw new Error("Invalid existing session ID");
 }
 private url(suffix = ""): string { return new URL(`/session/${encodeURIComponent(this.session)}${suffix}`, this.base).href; }
 async isAvailable(): Promise<boolean> {
  try { return (await fetch(this.url(), { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
 }
 async start(): Promise<void> { if (!await this.isAvailable()) throw new Error("Existing session is not available"); }
 async request(text: string, respond = true): Promise<string> {
  const abort = new AbortController(); this.pending.add(abort);
  const timer = setTimeout(() => abort.abort(), 120_000);
  try {
   let model: { providerID: string; modelID: string } | undefined;
   if (this.model) {
    const slash = this.model.indexOf("/");
    if (slash < 1) throw new Error("Session model requires provider/model");
    model = { providerID: this.model.slice(0, slash), modelID: this.model.slice(slash + 1) };
   }
   const response = await fetch(this.url("/message"), { method: "POST", signal: abort.signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ parts: [{ type: "text", text }], noReply: !respond, model }) });
   if (!response.ok) throw new Error(`Session push failed: HTTP ${response.status}`);
   const result = await response.json() as { info?: { error?: unknown }; parts?: Array<{ type: string; text?: string }> };
   if (result.info?.error) throw new Error(`Session model failed: ${JSON.stringify(result.info.error)}`);
   if (!respond) return "";
   const answer = result.parts?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n").trim();
   if (!answer) throw new Error("Session returned no answer");
   return answer;
  } finally { clearTimeout(timer); this.pending.delete(abort); }
 }
 close(): void { for (const abort of this.pending) abort.abort(); this.pending.clear(); }
}

export async function runWireAgentBridge(): Promise<void> {
 const name = process.env.NAKATA_WIRE_BRIDGE_NAME ?? "";
 const server = process.env.NAKATA_WIRE_BRIDGE_OPENCODE_URL;
 const session = process.env.NAKATA_WIRE_BRIDGE_OPENCODE_SESSION;
 const native = process.env.NAKATA_WIRE_BRIDGE_SOCKET;
 if (!native && !(server && session)) throw new Error("Direct push requires an existing session socket or HTTP session server + session; command workers are disabled");
 const path = bridgeRecordPath(name);
 mkdirSync(join(runtimeHome(), ".svelka", "wire-bridges"), { recursive: true, mode: 0o700 });
 const lock = path + ".lock";
 try { mkdirSync(lock, { mode: 0o700 }); }
 catch {
  let owner: { pid?: number; processStart?: string } = {};
  try { owner = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")); } catch {}
  if ((!owner.pid || !owner.processStart) && Date.now() - statSync(lock).mtimeMs < 5000 ||
      owner.pid && owner.processStart && processBirth(owner.pid) === owner.processStart) {
   throw new Error("Bridge is already running or starting: " + name);
  }
  rmSync(lock, { recursive: true }); mkdirSync(lock, { mode: 0o700 });
 }
 const birth = processBirth(process.pid);
 writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, processStart: birth }), { mode: 0o600 });
 let listener: WireListener | undefined;
 let adapter: NativeSessionAdapter | HttpSessionAdapter | undefined;
 let agent = "";
 const abort = new AbortController();
 let heartbeat: ReturnType<typeof setInterval> | undefined;
 let closed = false;
 const close = () => {
  if (closed) return; closed = true;
  abort.abort(); if (heartbeat) clearInterval(heartbeat);
  listener?.stop(); adapter?.close();
  if (agent) unregisterLogicalPeerSession(name, agent);
  rmSync(path, { force: true }); rmSync(lock, { recursive: true, force: true });
 };
 process.once("SIGTERM", () => { close(); process.exit(0); });
 process.once("SIGINT", () => { close(); process.exit(0); });
 process.once("exit", close);
 try {
  adapter = native ? new NativeSessionAdapter(native, name) : new HttpSessionAdapter(server!, session!, process.env.NAKATA_WIRE_BRIDGE_MODEL);
  await adapter.start();
  process.env.SVELKA_WIRE_NAME = name;
  const relay = resolveWireRelay();
  agent = ensureRegisteredWireIdentity(relay, { preferFresh: true });
  const record = { name, pid: process.pid, processStart: birth, id: agent, mode: "existing-session", relay };
  const temp = path + "." + process.pid + ".tmp";
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600 }); renameSync(temp, path);
  registerLogicalPeerSession(name, agent, relay);
  const push = async (request: WireMessage) => {
   if (closed) return;
   const respond = request.kind === "ask" || request.kind === "delegate";
   let answer: CommandAnswer;
   try {
    // onInbound calls this immediately for every message. No inbox read,
    // polling, serial pump, or per-message process spawn occurs here.
    const text = `[Wire ${request.kind} from ${request.from}; message ${request.id ?? "legacy"}]\n${request.text}`;
    const body = adapter instanceof HttpSessionAdapter
     ? await adapter.request(text, respond) : await adapter!.request(text);
    answer = { text: body, failed: false };
   } catch (error) { answer = { text: String(error), failed: true }; }
   if (closed) return;
   if (!respond) { if (answer.failed) console.error(answer.text); return; }
   try {
    const sent = await sendDurable({ from: agent, to: request.from, message: answer.text,
     msgType: "reply", replyTo: request.id, replyStatus: answer.failed ? "failed" : "completed", relay });
    if (sent.state !== "transport_delivered") console.error("Bridge reply retained in outbox: " + sent.state);
   } catch (error) { console.error("Bridge reply failed: " + String(error)); }
  };
  listener = new WireListener({ agent, relay, directPush: true,
   accept: (message) => isWireMessageAccepted(message.from, relay),
   onInbound: (message) => { void push(message).catch(console.error); }, onError: console.error });
  listener.start();
  let probing = false;
  heartbeat = setInterval(() => {
   if (probing || closed) return;
   probing = true;
   void (async () => {
    if (adapter && !await adapter.isAvailable()) { close(); return; }
    if (!closed) registerLogicalPeerSession(name, agent, relay);
   })().catch(close).finally(() => { probing = false; });
  }, 1000);
  await new Promise<void>((resolve) => {
   const timer = setInterval(() => { if (closed) { clearInterval(timer); resolve(); } }, 100);
  });
 } finally { close(); }
}
