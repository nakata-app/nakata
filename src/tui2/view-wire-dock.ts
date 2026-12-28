// Wire peer presence for the transcript view: the inline presence line, the
// compact badge, and the right-hand dock that renderView composes beside the
// transcript on wide terminals. Split out of view.ts.

import { paint, paintBold } from "./shared/paint.ts";
import type { Theme } from "./shared/theme.ts";
import { fitAnsi, renderBorderBox } from "./view-chrome.ts";

/** Peer label: hostname when registered, otherwise a fingerprint-tagged id so
 *  unnamed listeners (gateways, MCP bridges) stay distinguishable instead of
 *  all reading as the same bare "peer:<id>" prefix. */
export function wirePeerName(a: {
	id: string;
	hostname: string;
	publicKey?: string;
}): string {
	if (a.hostname) return a.hostname;
	const suffix = a.publicKey ? `\u00b7${a.publicKey}` : "";
	return `peer:${a.id.slice(0, 8)}${suffix}`;
}

/** Target identifier passed to `/wire send <target>` (hostname if set, else full peer id). */
export function wirePeerTarget(a: { id: string; hostname: string }): string {
	return a.hostname || a.id;
}

export interface ParsedWireSystemMessage {
	headerTag: string;
	bodyText: string;
	noteText: string;
}

const WIRE_TRANSPORT_NOTE_RE =
	/(?:^|\n)(?:Text you write in this session does not reach the sender\b[^\n]*|Answer with ONE call:\s*WireSend\b[^\n]*(?:\nNo other wire tool is needed for this message\.)?)$/;

/** Shared parser for `[wire <peer> · <kind>]` system message blocks. */
export function parseWireSystemMessage(text: string): ParsedWireSystemMessage | null {
	const headerMatch = /^\[wire ([^\]]+)\]\s*([\s\S]*)$/.exec(text);
	if (!headerMatch) return null;
	const headerTag = headerMatch[1]!.trim();
	const rawRest = (headerMatch[2] ?? "").trimEnd();
	const match = WIRE_TRANSPORT_NOTE_RE.exec(rawRest);
	const bodyText = (match ? rawRest.slice(0, match.index) : rawRest).trim();
	const noteText = match ? match[0].trim() : "";
	return { headerTag, bodyText, noteText };
}

/** Alert orange palette for inbound Wire message cards and overlays. */
export function wireMessageColors(mode: "dark" | "light"): {
	accent: string;
	body: string;
	note: string;
} {
	return mode === "light"
		? { accent: "#c2410c", body: "#9a3412", note: "#9a3412" }
		: { accent: "#ff8c2a", body: "#ffb066", note: "#b87333" };
}

/** Build or re-target a `/wire send <target> ...` composer draft when a session is clicked. */
export function composeWireSendInput(
	currentText: string,
	target: string,
): { text: string; cursor: number } {
	const existingSend = /^\s*\/wire\s+send\s+\S+(?:\s+([\s\S]*))?$/i.exec(currentText);
	if (existingSend) {
		const body = existingSend[1] ?? "";
		const text = `/wire send ${target} ${body}`;
		return { text, cursor: text.length };
	}
	const trimmed = currentText.trim();
	if (trimmed.length > 0 && !trimmed.startsWith("/")) {
		const text = `/wire send ${target} ${trimmed}`;
		return { text, cursor: text.length };
	}
	const text = `/wire send ${target} `;
	return { text, cursor: text.length };
}

/** Sort wire peers with online sessions first while preserving relative order. */
export function orderWireDockAgents<T extends { status: string }>(agents: readonly T[]): T[] {
	return [...agents].sort(
		(a, b) => Number(b.status === "online") - Number(a.status === "online"),
	);
}

/** Render the wire presence band (intercom-style): a fixed bordered box at the
 *  top of the frame, one line per LIVE peer with a status dot. Only online
 *  peers are shown — dead/ghost sessions are filtered out upstream so the box
 *  never fills with stale entries. */
export function renderWirePresence(
	agents: Array<{
		id: string;
		hostname: string;
		client?: string;
		status: string;
		live: string;
		publicKey?: string;
	}>,
	width: number,
	theme: Theme,
): string[] {
	if (!agents || agents.length === 0) return [];
	const parts: string[] = [];
	for (const a of agents) {
		const online = a.status === "online";
		const live = a.live || (online ? "idle" : "offline");
		// The live peer dot is always green (the thinking/tool distinction is
		// read from the label; the dot color is state-independent). toolOk can be
		// theme-based cyan/green; the peer dot should be true green in every theme.
		const dot = online ? paint("●", "ansi:green") : paint("○", theme.system);
		const name = wirePeerName(a);
		const displayName = `${name} [${a.client || "wire"}]`;
		const label = live.startsWith("tool:")
			? `${displayName} ${live.slice(5)}`
			: live === "thinking"
				? `${displayName} thinking`
				: live === "offline"
					? `${displayName} offline`
					: displayName;
		parts.push(`${dot} ${paint(label, online ? theme.assistant : theme.system)}`);
	}
	const innerWidth = Math.max(4, width - 4);
	const inner = parts.map((part) => fitAnsi(part, innerWidth));
	const header = paintBold(`● peers (${agents.length})`, theme.header);
	return renderBorderBox([header, ...inner], width, theme, {
		borderColor: theme.system,
	});
}

export const WIRE_DOCK_WIDTH = 32;
// Keep at least ~50 columns for the transcript beside the 32-column dock.
export const WIRE_DOCK_MIN_TERMINAL_WIDTH = 84;

function wireLiveLabel(live: string, online: boolean): string {
	if (!online) return "offline";
	if (!live) return "idle";
	if (live.startsWith("tool:")) return live.slice(5) || "tool";
	return live === "thinking" ? "thinking" : "idle";
}

/** Compact trigger shown when the peer dock is closed. */
export function renderWirePresenceBadge(
	agents: Array<{ id: string; hostname: string; status: string; live: string }>,
	width: number,
	theme: Theme,
	hint = "Alt+P open",
): string[] {
	if (agents.length === 0) return [];
	const online = agents.filter((agent) => agent.status === "online").length;
	return [
		fitAnsi(
			paintBold(`◈ peers · ${online} online`, theme.header) +
			paint(`  ${hint} · /wire peers`, theme.system),
			Math.max(1, width),
		),
	];
}

/** Render the wire dock as a compact, borderless overlay rail. */
function renderWireDockFrame(lines: string[], width: number, theme: Theme): string[] {
	const outerWidth = Math.max(4, width);
	const title = `WIRE FLEET${lines[0] ? `  ${lines[0]}` : ""}`;
	const body = lines.slice(1).map((line) => fitAnsi(line, outerWidth));
	return [fitAnsi(paintBold(title, theme.header), outerWidth), ...body];
}

export interface WireDockPeerRow {
	/** 0-based line offset inside the rendered dock lines array. */
	offset: number;
	id: string;
	hostname: string;
	target: string;
}

export interface WireDockLayout {
	lines: string[];
	peerRows: WireDockPeerRow[];
}

/** Build the TUI2 right-edge peer dock together with row offsets for click hit-testing. */
export function buildWireDockLayout(
	agents: Array<{
		id: string;
		hostname: string;
		client?: string;
		status: string;
		live: string;
		publicKey?: string;
	}>,
	width: number,
	theme: Theme,
	maxPeers = 12,
): WireDockLayout {
	const online = agents.filter((agent) => agent.status === "online").length;
	const away = Math.max(0, agents.length - online);
	const ordered = orderWireDockAgents(agents);
	const innerWidth = Math.max(0, Math.max(4, width) - 4);
	const content: string[] = [
		paint(`● ${online} online${away > 0 ? `  ○ ${away} away` : ""}`, theme.system),
		paint("─".repeat(innerWidth), theme.system),
	];
	const peerRows: WireDockPeerRow[] = [];
	if (ordered.length === 0) {
		content.push(paint("No live peers", theme.system));
	} else {
		const visible = ordered.slice(0, Math.max(1, maxPeers));
		for (const agent of visible) {
			const isOnline = agent.status === "online";
			const dot = isOnline ? paint("●", "ansi:green") : paint("○", theme.system);
			const name = wirePeerName(agent);
			const client = agent.client || "wire";
			const redundantClient =
				client !== "wire" && name.toLowerCase().startsWith(`${client.toLowerCase()}-`);
			const displayName = redundantClient ? name : `${name} [${client}]`;
			const live = wireLiveLabel(agent.live, isOnline);
			const status = live.toUpperCase().slice(0, Math.max(4, Math.min(9, innerWidth - 10)));
			const nameWidth = Math.max(6, innerWidth - 4 - status.length - 1);
			const nameCell = fitAnsi(paint(displayName, isOnline ? theme.assistant : theme.system), nameWidth);
			const statusColor = !isOnline
				? theme.system
				: live === "thinking"
					? theme.thinking
					: live.startsWith("tool")
						? theme.toolRunning
						: theme.assistant;
			const offset = content.length;
			content.push(`${dot} ${nameCell} ${paint(status, statusColor)}`);
			peerRows.push({
				offset,
				id: agent.id,
				hostname: agent.hostname,
				target: wirePeerTarget(agent),
			});
		}
		if (visible.length < ordered.length) {
			content.push(paint(`+${ordered.length - visible.length} more`, theme.system));
		}
	}
	content.push(paint("─".repeat(innerWidth), theme.system), paint("click peer · alt+p close", theme.system));
	return {
		lines: renderWireDockFrame(content, Math.max(4, width), theme),
		peerRows,
	};
}

/** Render the intentional, quiet peer dock used on the right edge of TUI2. */
export function renderWireDock(
	agents: Array<{
		id: string;
		hostname: string;
		client?: string;
		status: string;
		live: string;
		publicKey?: string;
	}>,
	width: number,
	theme: Theme,
): string[] {
	return buildWireDockLayout(agents, width, theme).lines;
}

/** Overlay a fixed-width dock onto the right side of transcript-only rows. */
export function composeRightWireDock(
	lines: string[],
	dock: string[],
	width: number,
	frameStart: number,
	transcriptStart: number,
	transcriptEnd: number,
	dockWidthOverride?: number,
): string[] {
	const dockWidth = Math.min(dockWidthOverride ?? WIRE_DOCK_WIDTH, Math.max(4, width - 4));
	const leftWidth = Math.max(0, width - dockWidth - 1);
	const composeStart = Math.max(frameStart, transcriptStart);
	return lines.map((line, index) => {
		const frameIndex = frameStart + index;
		if (
			frameIndex < composeStart ||
			frameIndex >= transcriptEnd ||
			frameIndex >= composeStart + dock.length ||
			leftWidth === 0
		) {
			return line;
		}
		const dockIndex = frameIndex - composeStart;
		return `${fitAnsi(line, leftWidth)} ${fitAnsi(dock[dockIndex]!, dockWidth)}`;
	});
}
