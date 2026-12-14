// Manages user-added CLI agent bridges for Wire. The goal is dead-simple UX:
// `/wire add mycli "mycli run {PROMPT}"` registers any CLI as a Wire
// worker peer; `/wire connect` attaches to an existing native socket session.
//
// Registry is a small JSON at ~/.svelka/wire-agents.json so added agents
// survive restarts. Each supervised bridge owns a fresh process identity;
// a configured name cannot be replaced until its bridge is removed.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { bridgeRecordPath, stopOwnedBridge } from "./wire-agent-bridge.ts";
import { resolveWireRelay } from "./wire-relay-config.ts";
import { WIRE_BIN } from "./wire.ts";
import { assertPrivateSocket } from "./wire-native-session.ts";

const SVELKA_DIR = join(homedir(), ".svelka");
const REGISTRY = join(SVELKA_DIR, "wire-agents.json");

export interface WireAgent {
	/** Human name used with `/wire send <name>` (also the bridge identity). */
	name: string;
	/** Shell command template; {PROMPT} is replaced with the incoming message. */
	command: string;
	socket?: string;
	/** When the agent was added (ISO). */
	addedAt: string;
}

function ensureDir(): void {
	if (!existsSync(SVELKA_DIR)) mkdirSync(SVELKA_DIR, { recursive: true });
}

export function listWireAgents(): WireAgent[] {
	try {
		if (!existsSync(REGISTRY)) return [];
		const parsed = JSON.parse(readFileSync(REGISTRY, "utf8"));
		return Array.isArray(parsed) ? (parsed as WireAgent[]) : [];
	} catch {
		return [];
	}
}

function saveWireAgents(agents: WireAgent[]): void {
	ensureDir();
	writeFileSync(REGISTRY, `${JSON.stringify(agents, null, 2)}\n`, "utf8");
}

/** A name is a safe bridge hostname: letters, digits, dash, underscore. */
export function isValidAgentName(name: string): boolean {
	return /^[A-Za-z0-9_-]{1,64}$/.test(name);
}

/**
 * Launch (or re-launch) the generic bridge for one agent in the background.
 * Returns nothing; inspect via `wire discover` or the registry.
 */
export async function launchBridge(agent: WireAgent): Promise<void> {
 const args = /^(bun|node)(?:\.exe)?$/.test(basename(process.execPath))
  ? [resolve(process.argv[1]!), "--wire-agent-bridge"] : ["--wire-agent-bridge"];
 const http = agent.socket?.startsWith("http:") ? new URL(agent.socket) : undefined;
 const child = spawn(process.execPath, args, {
		detached: true,
		stdio: "ignore",
		env: {
			...process.env,
   NAKATA_WIRE_BRIDGE_NAME: agent.name,
   NAKATA_WIRE_BRIDGE_COMMAND: agent.socket ? undefined : agent.command,
   NAKATA_WIRE_BRIDGE_SOCKET: http ? undefined : agent.socket,
   NAKATA_WIRE_BRIDGE_OPENCODE_URL: http?.origin,
   NAKATA_WIRE_BRIDGE_OPENCODE_SESSION: http?.pathname.split("/")[2],
   SVELKA_WIRE_RELAY: resolveWireRelay(),
   SVELKA_WIRE_BIN: WIRE_BIN,
		},
	});
	let failure: Error | undefined;
	child.on("error", (error) => { failure = error; });
	child.unref();
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline) {
	 if (failure) throw failure;
	 if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Bridge ${agent.name} exited before becoming ready`);
	 try {
	  const record = JSON.parse(readFileSync(bridgeRecordPath(agent.name), "utf8"));
	  if (record.pid === child.pid && record.id) {
	   const peers = JSON.parse(execFileSync(WIRE_BIN, ["discover", "--json"], { encoding: "utf8", timeout: 750 }));
	   if (Array.isArray(peers) && peers.some((peer) => peer.id === record.id && peer.status === "online")) return;
	  }
	 } catch { /* not registered yet */ }
	 await new Promise((resolve) => setTimeout(resolve, 50));
	}
	child.kill("SIGTERM");
	throw new Error(`Bridge ${agent.name} did not become ready before timeout`);
}
/** Stop only the owned bridge process and remove its configuration. */
export function removeWireAgent(name: string): boolean {
	const agents = listWireAgents();
	const next = agents.filter((a) => a.name !== name);
	if (next.length === agents.length) return false;
	stopOwnedBridge(name);
	saveWireAgents(next);
	return true;
}

export async function connectWireAgent(name: string, socket: string): Promise<WireAgent> {
 if (!isValidAgentName(name)) throw new Error("Invalid agent name");
 if (socket.startsWith("http:")) {
  const url = new URL(socket);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/^\/session\/ses[A-Za-z0-9_-]+$/.test(url.pathname) || url.username || url.password || url.search || url.hash) throw new Error("Use a local OpenCode /session/ses... URL");
 } else assertPrivateSocket(socket);
 const agents = listWireAgents();
 if (agents.some((agent) => agent.name === name)) throw new Error("Agent name already configured: " + name);
 const agent: WireAgent = { name, command: "", socket, addedAt: new Date().toISOString() };
 saveWireAgents([...agents, agent]);
 try { await launchBridge(agent); }
 catch (error) { saveWireAgents(listWireAgents().filter((entry) => entry.name !== name)); throw error; }
 return agent;
}
