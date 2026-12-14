export type PeerComposerCommand =
	| { kind: "list" }
	| { kind: "local" }
	| { kind: "select"; target: string }
	| { kind: "send"; target: string; message: string; select: boolean };

export function parsePeerComposerCommand(text: string): PeerComposerCommand | null {
	const match = /^\/peer(?:\s+(.*))?$/i.exec(text.trim());
	if (!match) return null;

	const raw = match[1]?.trim() ?? "";
	if (!raw || /^list$/i.test(raw)) return { kind: "list" };
	if (/^(?:local|svelka|off)$/i.test(raw)) return { kind: "local" };

	const explicitSend = /^send\s+(\S+)\s+([\s\S]+)$/i.exec(raw);
	if (explicitSend) {
		return {
			kind: "send",
			target: explicitSend[1]!,
			message: explicitSend[2]!.trim(),
			select: false,
		};
	}

	const shorthandSend = /^(\S+)\s+([\s\S]+)$/.exec(raw);
	if (shorthandSend) {
		return {
			kind: "send",
			target: shorthandSend[1]!,
			message: shorthandSend[2]!.trim(),
			select: true,
		};
	}

	return { kind: "select", target: raw };
}
