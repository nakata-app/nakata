import { existsSync } from "node:fs";
import type { LocalCommand } from "../types.ts";
import {
	WIRE_BIN,
	resolveWireTarget,
	formatLiveWirePeers,
	getActiveWireSession,
	runWire,
} from "../../tools/wire.ts";
import {
	startWireListener,
	stopWireListener,
	wireListenerStatus,
} from "../../tools/wire-listener-singleton.ts";
import { showWirePicker } from "../../tui2/shared/WirePicker.ts";
import {
	connectWireAgent,
	listWireAgents,
	removeWireAgent,
} from "../../tools/wire-agents.ts";
import { runDialogue, formatDialogue } from "../../tools/wire-dialogue.ts";
import { listUnresolvedOutbox } from "../../tools/wire-outbox.ts";
import { listThreadMessages, readMessage, readThread } from "../../tools/wire-message-ledger.ts";

// /wire is the user-facing surface of the agent mesh. It exposes SEND, listen
// (push mode), and inspection (status/discover/whoami). Push mode runs a
// background `wire listen`; inbound peer messages are folded into the next turn
// boundary, so the agent sees peer traffic without polling every turn. Push is
// opt-in via `/wire listen on` and pays tokens only when a turn is running.

function isValidAgentId(value: string): boolean {
	return value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value);
}

function wire(args: string[]): string {
	return runWire(args);
}

export const wireCommand: LocalCommand = {
	type: "local",
	name: "wire",
	description: "Wire: /wire [send|listen|ledger|status|discover|whoami|help]",
	async execute(input) {
		const sub = input.args[0]?.toLowerCase();

		const binaryRequired =
			!sub ||
			new Set([
				"add",
				"dialogue",
				"rsi-dialogue",
				"talk",
				"agents",
				"list",
				"remove",
				"rm",
				"send",
				"listen",
				"status",
				"discover",
				"whoami",
			]).has(sub);
		if (binaryRequired && !existsSync(WIRE_BIN)) {
			return {
				content: `Wire binary not found at ${WIRE_BIN}. Set SVELKA_WIRE_BIN to the Wire binary path.`,
				isError: true,
			};
		}

		// ── no subcommand: show the arrow-key action picker ─────────────────
		// So the user never has to memorize send/listen/discover. Pick an
		// action; send shows a ready-to-edit template, the others run directly.
		if (!sub) {
			const action = await showWirePicker();
			if (!action) return { content: "Wire: cancelled." };
			if (action === "send") {
				return {
					content:
						"To send a message type (keep the quotes):\n" +
						'  /wire send <agent-name> "message"\n' +
						'Example:  /wire send reviewer "how is the project going?"\n' +
						"To see who is online: /wire discover",
				};
			}
			if (action === "listen") {
				try {
					startWireListener();
					return {
						content:
							"Listening ON. Incoming messages are pushed directly into this session. " +
							"To stop: /wire listen off",
					};
				} catch (err) {
					return { content: `wire listen failed: ${err}`, isError: true };
				}
			}
			if (action === "dialogue") {
				return {
					content:
						"To make two agents talk to each other:\n" +
						'  /wire dialogue <agentA> <agentB> "topic"\n' +
						'Example:  /wire dialogue deepseek nemotron "ai education"\n' +
						"You watch; the main session is not split.",
				};
			}
			if (action === "agents") {
				const names = listWireAgents()
					.map((a) => a.name)
					.join(", ");
				return {
					content: names
						? `Ekli agent'lar: ${names}\nYeni eklemek: /wire connect <name> <session endpoint>`
						: "No agents wired yet. Add one: /wire connect <name> <session endpoint>",
				};
			}
			// discover
			try {
				return { content: formatLiveWirePeers() || "No peers found." };
			} catch {
				return {
					content: "wire discover failed (relay may be down).",
					isError: true,
				};
			}
		}

  if (sub === "connect") {
   const name = input.args[1], socket = input.args[2];
   if (!name || !socket) return { content: "Usage: /wire connect <name> uds:/absolute/session.sock OR http://127.0.0.1:PORT/session/ses_ID", isError: true };
   try {
    await connectWireAgent(name, socket);
    return { content: `Connecting ${name} to its existing session. Use /wire peers to confirm readiness.` };
   } catch (error) { return { content: String(error), isError: true }; }
  }
		if (sub === "add") {
			return { content: "Command workers are removed. Connect an existing session with /wire connect <name> <session endpoint>.", isError: true };
		}

		// ── dialogue ──────────────────────────────────────────────────────
		// /wire dialogue <A> <B> <topic...>  make two agents talk to each other
		// for a few rounds while you watch; your own session is untouched.
		if (sub === "dialogue" || sub === "talk" || sub === "rsi-dialogue") {
			const agentA = input.args[1];
			const agentB = input.args[2];
			const topic = input.args.slice(3).join(" ");
			if (!agentA || !agentB || !topic) {
				return {
					content: "Usage: /wire dialogue|rsi-dialogue <agentA> <agentB> <konu>",
					isError: true,
				};
			}
			try {
				const fromId = getActiveWireSession()?.id || startWireListener();
				const diagnostics: string[] = [];
				const result = await runDialogue({
					topic,
					agentA,
					agentB,
					fromId,
					rounds: 3,
					rsiHandoff: sub === "rsi-dialogue",
					onDiagnostic: sub === "rsi-dialogue" ? (reason) => {
						if (diagnostics.length < 8) diagnostics.push(reason);
					} : undefined,
				});
				return { content: formatDialogue(result, diagnostics) };
			} catch (err) {
				return { content: `wire dialogue failed: ${err}`, isError: true };
			}
		}

		// ── agents (list) ───────────────────────────────────────────────────
		if (sub === "agents" || sub === "list") {
			const agents = listWireAgents();
			if (agents.length === 0) {
				return {
					content:
						"No CLI agents registered. Add one: /wire connect <name> <session endpoint>",
				};
			}
			return {
				content: [
					"Registered CLI agents:",
					...agents.map((a) => `  ${a.name}  →  ${a.command}`),
					"",
					'Mesaj: /wire send <name> "..."',
				].join("\n"),
			};
		}

		// ── remove ──────────────────────────────────────────────────────────
		if (sub === "remove" || sub === "rm") {
			const name = input.args[1];
			if (!name) {
				return { content: "Usage: /wire remove <name>", isError: true };
			}
			return {
				content: removeWireAgent(name)
					? `"${name}" removed from the registry. (Stop the bridge manually if one is running.)`
					: `"${name}" is not registered.`,
			};
		}

		// ── send ────────────────────────────────────────────────────────────
		// /wire send <to> <message...>            uses this agent's own identity
		// /wire send --from <id> <to> <message>   pins an explicit sender
		// /wire send --msg-type <t> <to> <msg>    ask|reply|delegate|share
		if (sub === "send") {
			let rest = input.args.slice(1);
			let from = "";
			let msgType = "ask";
			if (rest[0] === "--from") {
				from = rest[1] ?? "";
				rest = rest.slice(2);
				if (!isValidAgentId(from)) {
					return { content: "Invalid sender identity.", isError: true };
				}
			}
			if (rest[0] === "--msg-type") {
				msgType = (rest[1] ?? "ask").toLowerCase();
				rest = rest.slice(2);
				if (!["ask", "reply", "delegate", "share"].includes(msgType)) {
					return {
						content: "msg-type must be one of: ask, reply, delegate, share",
						isError: true,
					};
				}
			}
			const to = rest[0];
			const message = rest.slice(1).join(" ");
			if (!to || !message) {
				return {
					content:
						"Usage: /wire send [--from <id>] [--msg-type <t>] <to> <message>",
					isError: true,
				};
			}
			if (!isValidAgentId(to)) {
				return { content: "Invalid destination identity.", isError: true };
			}
			try {
				// Use a REGISTERED sender so the relay does not reject the signature
				// with 401 when the default identity was minted on another machine.
				// (See WireSend in tools/wire.ts for the full rationale.)
				const sender = from || getActiveWireSession()?.id || startWireListener();
				// `to` may be a human name; resolve it to the hex id wire needs.
				const toId = resolveWireTarget(to);
				const out = wire([
					"send",
					"--from",
					sender,
					"--to",
					toId,
					"--msg-type",
					msgType,
					"--message",
					message,
				]);
				const label = toId === to ? to : `${to} (${toId})`;
				return {
					content:
						(out ? `${out}\n` : "") +
						`Message sent: ${sender} → ${label} [${msgType}]\n` +
						`  content: ${message}`,
				};
			} catch (err) {
				return { content: `wire send failed: ${err}`, isError: true };
			}
		}

		// ── listen (push mode) ───────────────────────────────────────────────
		// /wire listen [on|off|status]  toggle background push listener
		if (sub === "listen") {
			const action = input.args[1]?.toLowerCase() ?? "status";
			if (action === "on" || action === "start") {
				try {
					const agent = startWireListener();
					return {
						content: `Wire push mode ON. Listening as ${agent}. Every incoming message is pushed directly into this session.`,
					};
				} catch (err) {
					return { content: `wire listen failed: ${err}`, isError: true };
				}
			}
			if (action === "off" || action === "stop") {
				stopWireListener();
				return { content: "Wire push mode OFF. Background listener stopped." };
			}
			const s = wireListenerStatus();
			const lines = [
				`Wire push mode: ${s.on ? "ON" : "OFF"}`,
				`  state:  ${s.status}`,
				`  agent:  ${s.agent ?? "(none)"}`,
				"  delivery: direct session push",
			];
			if (s.lastError) lines.push(`  error:  ${s.lastError}`);
			return { content: lines.join("\n") };
		}

		// ── ledger (observability: contract §15) ─────────────────────────────
		// /wire ledger                 unresolved SENDS still in the durable outbox
		// /wire ledger <messageId>     one message's full lifecycle state
		// /wire ledger thread <id>     every message recorded under one thread
		if (sub === "ledger") {
			const arg1 = input.args[1];
			if (arg1 === "thread" && input.args[2]) {
				const threadId = input.args[2];
				const thread = readThread(threadId);
				const messages = listThreadMessages(threadId);
				if (!thread && messages.length === 0) {
					return { content: `No thread found for id ${threadId}.` };
				}
				const lines = [
					`Thread ${threadId}${thread ? ` (${thread.resolved ? "resolved" : "open"})` : ""}`,
					...(thread ? [`  objective:    ${thread.objective}`, `  participants: ${thread.participants.join(", ")}`] : []),
					"",
					...messages.map(
						(m) =>
							`  [${m.state}] ${m.from} -> ${m.to} (${m.kind}, retries=${m.retryCount}${m.lastError ? `, lastError=${m.lastError}` : ""})`,
					),
				];
				return { content: lines.join("\n") };
			}
			if (arg1) {
				const message = readMessage(arg1);
				if (!message) return { content: `No ledger record found for message id ${arg1}.` };
				return {
					content: [
						`Message ${message.id}`,
						`  thread:       ${message.threadId}`,
						`  from -> to:   ${message.from} -> ${message.to}`,
						`  kind:         ${message.kind}`,
						`  state:        ${message.state}`,
						`  reply owner:  ${message.replyOwnerSession ?? "(none)"}${message.replyOwnerLeaseExpiresAt ? ` (lease until ${new Date(message.replyOwnerLeaseExpiresAt).toISOString()})` : ""}`,
						`  retry count:  ${message.retryCount}`,
						...(message.lastError ? [`  last error:   ${message.lastError}`] : []),
					].join("\n"),
				};
			}
			const unresolved = listUnresolvedOutbox();
			if (unresolved.length === 0) {
				return { content: "Durable outbox: nothing unresolved (every send reached a terminal state)." };
			}
			return {
				content: [
					`Durable outbox: ${unresolved.length} unresolved send(s)`,
					...unresolved.map(
						(r) => `  [${r.state}] ${r.id.slice(0, 12)}... ${r.from} -> ${r.to} (attempts=${r.attempts}${r.lastError ? `, lastError=${r.lastError}` : ""})`,
					),
				].join("\n"),
			};
		}

		// ── status ──────────────────────────────────────────────────────────
		if (sub === "status" || sub === "list") {
			try {
				return {
					content:
						wire(["list"]) ||
						"No registered agents (run /wire whoami to check your identity).",
				};
			} catch {
				return { content: "wire list failed (relay may be down).", isError: true };
			}
		}

		// ── discover ──────────────────────────────────────────────────────────
		if (sub === "discover" || sub === "peers") {
			try {
				return { content: formatLiveWirePeers() || "No peers discovered." };
			} catch {
				return { content: "wire discover failed (relay may be down).", isError: true };
			}
		}

		// ── whoami ──────────────────────────────────────────────────────────
		if (sub === "whoami") {
			const id = input.args[1] ?? getActiveWireSession()?.id;
			if (id && !isValidAgentId(id)) {
				return { content: "Invalid agent identity.", isError: true };
			}
			try {
				return { content: wire(id ? ["whoami", "--id", id] : ["whoami"]) || "Not registered." };
			} catch {
				return { content: "wire whoami failed.", isError: true };
			}
		}

		// ── help / default ──────────────────────────────────────────────────
		return {
			content: [
				"Agent wire commands:",
				"  /wire connect <name> uds:/path.sock  push into an existing agent session over a unix socket",
				"  /wire connect <name> http://127.0.0.1:PORT/session/ses_ID  push into an existing agent session over HTTP",
				"  /wire agents                       list your registered CLI agents",
				"  /wire remove <name>                unregister a CLI agent",
				"  /wire dialogue <A> <B> <topic>    two agents debate each other while you watch",
				"  /wire rsi-dialogue <A> <B> <topic>  verified, fail-closed RSI dialogue",
				"  /wire send <to> <message>          message a peer (your identity is auto-created)",
				"  /wire send --from <id> <to> <msg>  message a peer as a specific identity",
				"  /wire listen [on|off|status]       direct session push",
				"  /wire ledger [id | thread <id>]    durable delivery/reply-ownership state (no silent drops)",
				"  /wire status                       list registered agents on the relay",
				"  /wire discover                     find peers on the relay",
				"  /wire whoami [id]                  show your (or another) identity",
				"",
				"Every message is pushed into the connected session. Requests start a turn when idle,",
				"or enter the running turn at its next safe provider boundary. There is no inbox.",
				"With push mode off, this session is offline.",
				"",
				`  binary: ${WIRE_BIN}`,
				"  set SVELKA_WIRE_BIN to override",
			].join("\n"),
		};
	},
};
