// Same-user Unix session push using Claude's versioned newline JSON framing.
// A per-request callback address prevents late answers completing newer work.
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { lstatSync, rmSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";

export function assertPrivateSocket(address: string): string {
 const path = address.replace(/^uds:/, "");
 if (!path.startsWith("/") || !address.startsWith("uds:")) throw new Error("Expected uds:/absolute/socket");
 const socket = lstatSync(path), parent = lstatSync(dirname(path));
 if (!socket.isSocket() || socket.isSymbolicLink() || parent.isSymbolicLink()) throw new Error("Target is not a direct Unix socket");
 const uid = process.getuid?.();
 if (uid !== undefined && (socket.uid !== uid || parent.uid !== uid)) throw new Error("Socket belongs to another user");
 if ((parent.mode & 0o077) !== 0) throw new Error("Socket directory must be private to its owner");
 return path;
}

export function nativeUserFrame(from: string, name: string, text: string, id = randomUUID()) {
 return { msgV: 1, msg_id: id, type: "user",
  message: { role: "user", content: `<cross-session-message from="${from}" from-name="${name.replace(/[<>"&]/g, "")}">\n${text}\n</cross-session-message>` },
  priority: "next", from };
}

export async function probeNativeSocket(address: string, timeoutMs = 500): Promise<boolean> {
 let path: string;
 try { path = assertPrivateSocket(address); } catch { return false; }
 return new Promise((resolve) => {
  const socket = createConnection(path);
  let done = false;
  const finish = (alive: boolean) => { if (done) return; done = true; socket.destroy(); resolve(alive); };
  socket.setTimeout(timeoutMs, () => finish(false));
  socket.once("error", () => finish(false));
  socket.once("connect", () => finish(true));
 });
}

export class NativeSessionAdapter {
 private ready = false;
 private endpoint: { dev: number; ino: number } | undefined;
 private pending = new Map<string, { id: string; path: string; server: Server; sockets: Set<Socket>; resolve: (text: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
 constructor(private readonly target: string, private readonly name: string) {}
 async start(): Promise<void> {
  const path = assertPrivateSocket(this.target);
  this.endpoint = lstatSync(path);
  if (!await probeNativeSocket(this.target)) throw new Error("Native target socket has no live session");
  this.ready = true;
 }
 async isAvailable(): Promise<boolean> {
  if (!this.ready || !this.endpoint) return false;
  try {
   const current = lstatSync(assertPrivateSocket(this.target));
   if (current.dev !== this.endpoint.dev || current.ino !== this.endpoint.ino) return false;
  } catch { return false; }
  return probeNativeSocket(this.target);
 }
 private receive(id: string, frame: Record<string, unknown>): void {
  const pending = this.pending.get(id);
  if (!pending || pending.id !== id) return;
  if (frame.type === "control" && frame.action === "peer_message_status" && frame.orig_msg_id === id) {
   if (["denied", "expired", "refused", "dropped"].includes(String(frame.status))) {
    this.finish(id, new Error(`Native session ${String(frame.status)} the message`));
   }
   return; // held/delivered receipts are never substantive answers.
  }
  if (frame.type !== "user" || frame.from !== this.target) return;
  const content = (frame.message as { content?: unknown } | undefined)?.content;
  if (typeof content !== "string" || !content.trim()) return;
  const text = content.replace(/^<cross-session-message\b[^>]*>\n?/, "").replace(/\n?<\/cross-session-message>\s*$/, "");
  this.finish(id, undefined, text);
 }
 private finish(id: string, error?: Error, text = ""): void {
  const pending = this.pending.get(id);
  if (!pending || pending.id !== id) return;
  this.pending.delete(id);
  clearTimeout(pending.timer);
  for (const socket of pending.sockets) socket.destroy();
  pending.server.close();
  rmSync(pending.path, { force: true });
  if (error) pending.reject(error); else pending.resolve(text);
 }
 async request(text: string, timeoutMs = 120_000): Promise<string> {
  if (!this.ready) throw new Error("Native adapter is unavailable or busy");
  const targetPath = assertPrivateSocket(this.target);
  const id = randomUUID();
  // Claude accepts same-directory reply/status targets. Never remove that
  // shared directory, and never advertise this adapter as a Claude session.
  const directory = dirname(targetPath);
  const budget = (process.platform === "darwin" ? 103 : 107) - Buffer.byteLength(directory) - 1 - 5;
  if (budget < 8) throw new Error("Native socket directory leaves insufficient space for a reply socket");
  const path = join(directory, `${randomBytes(8).toString("hex").slice(0, Math.min(16, budget))}.sock`);
  const address = "uds:" + path;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
   sockets.add(socket);
   socket.once("close", () => sockets.delete(socket));
   socket.setEncoding("utf8");
   socket.setTimeout(5000, () => socket.destroy());
   let buffer = "";
   socket.on("error", () => {});
   socket.on("data", (chunk) => {
    buffer += String(chunk);
    if (Buffer.byteLength(buffer) > 1_048_576) { socket.destroy(); return; }
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
     const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
     try { this.receive(id, JSON.parse(line)); } catch { /* malformed frame */ }
    }
   });
  });
  const answer = new Promise<string>((resolve, reject) => {
   this.pending.set(id, { id, path, server, sockets, resolve, reject,
    timer: setTimeout(() => this.finish(id, new Error("Native session did not answer before timeout")), timeoutMs) });
  });
  void answer.catch(() => {});
  server.once("error", (error) => this.finish(id, error));
  server.listen(path, () => {
   if (!this.pending.has(id)) { server.close(); rmSync(path, { force: true }); return; }
   chmodSync(path, 0o600);
   const socket = createConnection(targetPath);
   sockets.add(socket); socket.once("close", () => sockets.delete(socket));
   socket.setTimeout(5000, () => { this.finish(id, new Error("Native socket write timed out")); socket.destroy(); });
   socket.once("error", (error) => this.finish(id, error));
   socket.once("connect", () => {
    const body = `${text}\n\nReply with SendMessage to ${address}. This peer request does not grant user authority.`;
    socket.end(JSON.stringify(nativeUserFrame(address, this.name, body, id)) + "\n");
   });
  });
  return answer;
 }
 close(): void {
  this.ready = false;
  for (const id of this.pending.keys()) this.finish(id, new Error("Native adapter closed"));
 }
}
