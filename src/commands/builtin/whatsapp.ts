import type { LocalCommand } from "../types.ts";
import { runCliPairing } from "../../gateway/whatsappSetup.ts";

const HELP = [
	"WhatsApp setup",
	"  /whatsapp            → opens the interactive picker (country code + number)",
	"  /whatsapp <phone>    → set up directly, e.g. /whatsapp 905551234567",
	"  /whatsapp --group <id> → add a group by id",
	"",
	"In the TUI the picker renders the QR inline; in headless mode the QR prints",
	"to the terminal. Model is whatever SVELKA_MODEL is set to (currently",
	"gemini-3.5-flash-lite).",
].join("\n");

export const whatsappCommand: LocalCommand = {
	type: "local",
	name: "whatsapp",
	description:
		"Connect your own WhatsApp account. No args opens the interactive picker; pass a phone number to set up directly.",
	async execute(input) {
		const args = input.args;
		const group = args.includes("--group");
		const phoneArg = args.find((a) => !a.startsWith("--"));
		if (!phoneArg) {
			// TUI opens the picker via dispatch; headless shows help.
			return { content: HELP };
		}
		return { content: await runCliPairing(phoneArg, group) };
	},
};
