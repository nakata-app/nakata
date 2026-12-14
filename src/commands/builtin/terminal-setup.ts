import type { LocalCommand } from "../types.ts";
import { supportsHyperlinks } from "../../termio/supports-hyperlinks.ts";

type EnvLike = Record<string, string | undefined>;

export function diagnoseTerminal(env: EnvLike = process.env, stdoutSupported = false): string {
	const terminal = env.TERM_PROGRAM ?? env.LC_TERMINAL ?? (env.WT_SESSION ? "Windows Terminal" : undefined) ?? env.TERM ?? "unknown";
	const colour = env.COLORTERM === "truecolor" || env.COLORTERM === "24bit" || env.TERM?.includes("direct")
		? "truecolor"
		: env.TERM?.includes("256color") ? "256" : "basic";
	const multiplexer = env.TMUX ? "tmux" : env.STY ? "screen" : "none";
	const ssh = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
	const lines = [
		"Terminal capabilities",
		`Terminal: ${terminal}`,
		`TERM: ${env.TERM ?? "unset"}`,
		`Colour: ${colour}`,
		`Hyperlinks: ${supportsHyperlinks({ env, stdoutSupported }) ? "yes" : "no"}`,
		`Multiplexer: ${multiplexer}`,
		`SSH: ${ssh ? "yes" : "no"}`,
		`Alt screen: ${env.SVELKA_ALTSCREEN === "0" ? "disabled" : "enabled"}`,
	];
	if (colour !== "truecolor") lines.push("Tip: set COLORTERM=truecolor if the terminal supports 24-bit colour.");
	if (env.TMUX) lines.push('Tip: enable tmux set-clipboard, allow-passthrough and terminal-features ",*:RGB".');
	if (terminal === "Apple_Terminal" && ssh) lines.push("Note: Apple Terminal does not forward OSC 52 clipboard writes over SSH.");
	return lines.join("\n");
}

export const terminalSetupCommand: LocalCommand = {
	type: "local",
	name: "terminal-setup",
	description: "Diagnose terminal colour, links, tmux/SSH, and alt-screen support.",
	interactiveOnly: true,
	async execute() {
		return { content: diagnoseTerminal(process.env, Boolean(process.stdout.isTTY)) };
	},
};
