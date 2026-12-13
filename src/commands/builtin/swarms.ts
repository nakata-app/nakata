// /swarms: list first-class delegate sessions (Zeus/Fleet/Nest/Swarm).
// Local command: prints active + completed sessions as text (headless-safe).
// The interactive TUI pre-handles bare `/swarms` to open the fullscreen
// inspector instead (same split as /sessions: overlay in TUI, text here).
import type { CommandContext, CommandInput, LocalCommand } from "../types.ts";

export const swarmsCommand: LocalCommand = {
	type: "local",
	name: "swarms",
	description:
		"List delegate sessions (Zeus/Fleet/Nest/Swarm), active and completed. In the TUI this opens the fullscreen inspector.",
	async execute(input: CommandInput, ctx: CommandContext) {
		void input;
		const { listInspectableSessions } = await import("../../director/session-list.ts");
		const sessions = listInspectableSessions(ctx.cwd, ctx.sessionId ?? "");
		if (sessions.length === 0) return { content: "No swarm sessions yet." };
		const lines = sessions.map(
			(s) => `${s.status === "running" ? "…" : s.status === "completed" ? "✓" : s.status === "cancelled" ? "○" : "✗"} ${s.label} ${s.id.slice(0, 8)} · ${s.status} · ${s.done}/${s.total} · ${s.elapsedSec}s`,
		);
		return { content: lines.join("\n") };
	},
};
