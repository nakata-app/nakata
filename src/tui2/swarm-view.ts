// Fullscreen swarm session inspector (pure renderer). Renders the generic
// session list, one session (any kind: Zeus/Fleet/Nest/Swarm), or one worker
// as a fullscreen view: header with status + progress, one row per item,
// footer with existing Nakata keybinding conventions (Esc back, Enter
// inspect). Pure functions of (data, width): wrap at 40/60/80 columns, never
// mutate execution.
import type { InspectableDetail, InspectableSession } from "../director/session-list.ts";
import { paint } from "./shared/paint.ts";
import { breadcrumb, type ViewFrame } from "./swarm-nav.ts";

function wrap(text: string, width: number): string[] {
	const words = text.split(/\s+/).filter(Boolean);
	const lines: string[] = [];
	let cur = "";
	for (const w of words) {
		if (`${cur} ${w}`.trim().length > width) {
			if (cur) lines.push(cur);
			cur = w;
		} else cur = `${cur} ${w}`.trim();
	}
	if (cur) lines.push(cur);
	return lines.length ? lines : [""];
}

function rule(width: number): string {
	return "─".repeat(Math.max(8, Math.min(width, 60)));
}

/** Green for terminal/finished states, so a completed run reads as success. */
function statusText(status: string): string {
	const color = status === "completed" || status === "done" ? "ansi:green" : undefined;
	return paint(status.toUpperCase(), color);
}

function footer(width: number, workerMode = false): string[] {
	if (workerMode) {
		return [
			...wrap("←/→ Switch agent · PgUp/PgDn Scroll · Esc Back · q Close", width),
			...wrap("viewing does not pause execution", width),
		];
	}
	return [
		...wrap("Esc Back · Enter Inspect · q Close", width),
		...wrap("viewing does not pause execution", width),
	];
}

/** List level: every active or completed first-class session. */
export function renderSwarmList(
	sessions: InspectableSession[],
	stack: ViewFrame[],
	width: number,
	selected: number,
): string[] {
	const lines: string[] = [];
	lines.push(breadcrumb(stack));
	lines.push(`SWARMS · ${sessions.filter((s) => s.status === "running").length} RUNNING · ${sessions.length} TOTAL`);
	lines.push(rule(width));
	if (sessions.length === 0) lines.push("(no swarm sessions yet)");
	sessions.forEach((s, i) => {
		const mark = i === selected ? "▶ " : "  ";
		const state = s.status === "running" ? "…" : s.status === "completed" ? "✓" : s.status === "cancelled" ? "○" : "✗";
		const intelligence = s.intelligence ? ` · ${s.intelligence.complexity} · ${s.intelligence.workerCount}w` : "";
		lines.push(...wrap(`${mark}${state} ${s.label} · ${statusText(s.status)} · ${s.done}/${s.total} · ${s.elapsedSec}s${intelligence}`, width));
	});
	lines.push(rule(width));
	lines.push(...footer(width));
	return lines;
}

/** Session level: workers of one Zeus/Fleet/Nest/Swarm session. */
export function renderSwarmView(
	session: InspectableDetail,
	stack: ViewFrame[],
	width: number,
	selected: number,
): string[] {
	const lines: string[] = [];
	lines.push(breadcrumb(stack));
	lines.push(
		`${session.label.toUpperCase()} · ${statusText(session.status)} · ${session.done}/${session.total} agents · ${session.elapsedSec}s`,
	);
	lines.push(rule(width));
	if (session.intelligence) {
		lines.push(...wrap(`INTELLIGENCE · ${session.intelligence.complexity} · ${session.intelligence.workerCount} workers · ${session.intelligence.readOnlyWorkers} read-only / ${session.intelligence.writeWorkers} exclusive`, width));
		lines.push(...wrap(session.intelligence.reasons.join(" · "), width));
		lines.push(rule(width));
	}
	if (session.workers.length === 0) lines.push("(no workers started yet)");
	session.workers.forEach((w, i) => {
		const mark = i === selected ? "▶ " : "  ";
		const state = w.state === "running" ? "…" : w.state === "done" ? "✓" : "✗";
		lines.push(...wrap(`${mark}${state} ${w.type} #${w.index}: ${w.task}`, width));
		if (w.summary) lines.push(...wrap(`    ${w.summary.slice(0, 160)}`, width));
		if (w.error) lines.push(...wrap(`    error: ${w.error.slice(0, 160)}`, width));
	});
	if (session.errors.length > 0) {
		lines.push(...wrap(`errors: ${session.errors.length} (open a worker for detail)`, width));
	}
	lines.push(rule(width));
	lines.push(...footer(width));
	return lines;
}

/** Worker level: assigned task, status, outcome, recent activity, timing. */
export function renderSwarmWorker(
	session: InspectableDetail,
	workerIndex: number,
	stack: ViewFrame[],
	width: number,
): string[] {
	const lines: string[] = [];
	lines.push(breadcrumb(stack));
	const w = session.workers[workerIndex];
	if (!w) {
		lines.push("(worker not found)");
		lines.push(rule(width));
		lines.push(...footer(width, true));
		return lines;
	}
	lines.push(
		`${session.label.toUpperCase()} · ${w.type} #${w.index} (${workerIndex + 1}/${session.workers.length}) · ${statusText(w.state)}`,
	);
	lines.push(rule(width));
	lines.push(...wrap(`Task: ${w.task || "(none)"}`, width));
	lines.push(...wrap(`Elapsed: ${(w.elapsedMs / 1000).toFixed(1)}s`, width));
	if (w.confidence !== null && w.confidence !== undefined) lines.push(...wrap(`Confidence: ${w.confidence}`, width));
	if (w.tokens) lines.push(...wrap(`Tokens: ${w.tokens.input}+${w.tokens.output}`, width));
	if (w.activity.length > 0) {
		lines.push(...wrap("Activity:", width));
		for (const a of w.activity.slice(-10)) lines.push(...wrap(`· ${a}`, width));
	}
	if (w.summary) {
		lines.push(...wrap("Result:", width));
		lines.push(...wrap(w.summary.slice(0, 1200), width));
	}
	if (w.transcript && w.transcript.trim().length > 0) {
		lines.push(...wrap("Transcript:", width));
		const rawLines = w.transcript.slice(-8000).split("\n");
		const maxLines = 60;
		const shownLines = rawLines.length > maxLines
			? [`… (latest ${maxLines} of ${rawLines.length} lines)`, ...rawLines.slice(-maxLines)]
			: rawLines;
		for (const line of shownLines) {
			if (line.length === 0) lines.push("");
			else lines.push(...wrap(line, width));
		}
	}
	if (w.error) {
		lines.push(...wrap("Error:", width));
		lines.push(...wrap(w.error.slice(0, 500), width));
	}
	lines.push(rule(width));
	lines.push(...footer(width, true));
	return lines;
}