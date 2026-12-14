// Interactive AskUserQuestion over the stream-json transport.
//
// Headless runs have no TTY, so AskUserQuestion used to auto-pick the first
// option without the operator ever seeing the question. A host that keeps the
// CLI's stdin open (the desktop IDE) can opt in with `--ask-stdin`: every
// question is then emitted on stdout as one NDJSON line
//
//   {"type":"ask_user","id":"<id>","question":"...","header":"...",
//    "options":[{"label":"...","description":"..."}],"multiSelect":false}
//
// and the run blocks until the host writes the answer to stdin as one line
//
//   {"type":"ask_answer","id":"<id>","answers":["<label>", ...]}
//   {"type":"ask_answer","id":"<id>","dismissed":true}
//
// A dismissal, a closed stdin or an aborted run rejects the pending question;
// AskUserQuestion turns that rejection into an explicit "interactive input
// failed: <reason>" line for the model instead of silently inventing a choice.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

export interface AskQuestion {
	question: string;
	header?: string;
	options: { label: string; description?: string }[];
	multiSelect?: boolean;
}

interface Pending {
	resolve: (answers: string[]) => void;
	reject: (error: Error) => void;
}

export function createStdinAsker(opts: {
	write: (line: string) => void;
	input: NodeJS.ReadableStream;
	signal?: AbortSignal;
	newId?: () => string;
}): (q: AskQuestion) => Promise<string[]> {
	const pending = new Map<string, Pending>();
	let closedReason: string | null = null;
	let listening = false;

	const failAll = (reason: string) => {
		closedReason ??= reason;
		for (const [id, waiter] of pending) {
			pending.delete(id);
			waiter.reject(new Error(reason));
		}
	};

	// Attach lazily: a run that never asks never touches stdin.
	const listen = () => {
		if (listening) return;
		listening = true;
		const lines = createInterface({ input: opts.input, crlfDelay: Infinity });
		lines.on("line", (raw) => {
			let msg: unknown;
			try {
				msg = JSON.parse(raw);
			} catch {
				return; // not ours; the channel only carries answer lines
			}
			if (!msg || typeof msg !== "object") return;
			const m = msg as { type?: unknown; id?: unknown; answers?: unknown; dismissed?: unknown };
			if (m.type !== "ask_answer" || typeof m.id !== "string") return;
			const waiter = pending.get(m.id);
			if (!waiter) return;
			pending.delete(m.id);
			if (m.dismissed === true) {
				waiter.reject(new Error("dismissed by the user"));
				return;
			}
			const answers = Array.isArray(m.answers)
				? m.answers.filter((a): a is string => typeof a === "string")
				: [];
			waiter.resolve(answers);
		});
		lines.on("close", () => failAll("answer channel closed"));
	};

	opts.signal?.addEventListener("abort", () => failAll("run aborted"), { once: true });

	return (q) => {
		if (closedReason) return Promise.reject(new Error(closedReason));
		listen();
		const id = (opts.newId ?? randomUUID)();
		const answer = new Promise<string[]>((resolve, reject) => {
			pending.set(id, { resolve, reject });
		});
		opts.write(
			JSON.stringify({
				type: "ask_user",
				id,
				question: q.question,
				header: q.header,
				options: q.options.map((o) => ({ label: o.label, description: o.description })),
				multiSelect: q.multiSelect === true,
			}),
		);
		return answer;
	};
}
