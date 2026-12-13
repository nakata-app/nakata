// One local liveness predicate for the peer picker, presence and target resolution.
import { logicalPeerLivenessSnapshot } from "./wire-logical-peer.ts";
import { toHttpRelay } from "./wire-relay-config.ts";

export function pidAlive(pid: number): boolean {
 if (!Number.isSafeInteger(pid) || pid <= 0) return false;
 try { process.kill(pid, 0); return true; }
 catch (error) { return (error as { code?: string }).code === "EPERM"; }
}

export function isLoopbackRelay(relay: string): boolean {
 try {
  const host = new URL(toHttpRelay(relay)).hostname.replace(/^\[/, "").replace(/\]$/, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
 } catch { return false; }
}

export function isGhost(agent: { hostname: string }): boolean {
 if (!/^(nakata|svelka|agy)-/.test(agent.hostname)) return false;
 const match = /-(\d+)$/.exec(agent.hostname);
 return match !== null && !pidAlive(Number(match[1]));
}

export function isGhostForRelay(agent: { id?: string; hostname: string }, relay: string, ownership?: ReadonlyMap<string, boolean>): boolean {
 if (!isLoopbackRelay(relay)) return false;
 if (agent.id) {
  const snapshot = ownership ?? logicalPeerLivenessSnapshot(relay);
  const known = snapshot.get(agent.id);
  if (known !== undefined) return !known;
 }
 return isGhost(agent);
}

export function normalizeLiveDirectory<T extends { id: string; hostname: string; status: string }>(
 agents: readonly T[], relay: string, ownId?: string,
): T[] {
 const unique = new Map<string, T>();
 const ownership = isLoopbackRelay(relay) ? logicalPeerLivenessSnapshot(relay) : undefined;
 for (const agent of agents) {
  if (!agent || typeof agent.id !== "string" || !agent.id ||
      typeof agent.hostname !== "string" || agent.status !== "online" ||
      agent.id === ownId || isGhostForRelay(agent, relay, ownership)) continue;
  unique.set(agent.id, agent);
 }
 return [...unique.values()].sort((a, b) => a.id.localeCompare(b.id));
}
