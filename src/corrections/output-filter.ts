// Deterministic enforcement for learned rules the models keep violating.
// Live evidence (2026-07-18): with the "do not ask what to do after a
// greeting" rule promoted and injected at the END of the system prompt and
// into the last user message, laguna:free, deepseek-v4-pro and gpt-5.5 all
// committed the same violation ("hi, what's up?"). The prompt asks; this
// filter enforces: banned greeting-question patterns are trimmed from the
// first window of the reply, the rest flows untouched. Model-independent and
// only active while the rule is active.

export const GREETING_RULE_STATEMENT = "do not ask what to do after a greeting";

// TR + EN greeting-question patterns. Deliberately narrow: only the "what
// should I do to start" patterns; content sentences never match.
// Two classes: "ne var ne yok" never appears in natural text outside a
// greeting, so every form is trimmed. The others ("ne yapalim", "how can I
// help"...) can legitimately appear in a content sentence; only with a
// question mark or at sentence end
// bitiyorsa kirpilir (false-positive engeli: "ne yapalim sorusu..." korunur).
const GREETING_QUESTION =
	/(^|[,;:\s]+)(ne var ne yok(?:\s*[,;:]+\s*(?=anlat|buyur|s[oö]yle))?|(?:ne yapal[ıi]m|ne yapabilirim|(?:size\s+)?nas[ıi]l yard[ıi]mc[ıi] olabilirim|how can i help(?: you)?(?: today)?|what can i do for you|what would you like(?: to do)?(?: today)?)(?=\s*(?:\?|$|[.!\n])))(\s*\?+)?/giu;

/** Does the rendered correction context activate the greeting filter? */
export function greetingFilterWanted(correctionContext: string): boolean {
	const lower = correctionContext.toLocaleLowerCase("en-US");
	return lower.includes(GREETING_RULE_STATEMENT) || lower.includes("ne var ne yok");
}

/**
 * Buffers the first `window` chars of a streamed reply, clips banned
 * greeting-question phrases from that head, then passes everything else
 * through untouched. flush() releases early (turn end, tool call).
 */
export class GreetingQuestionFilter {
	private buffer = "";
	private released = false;
	constructor(private readonly window = 220) {}

	private clean(text: string): string {
		// Onek noktalama iceriyorsa (", ne var ne yok?") onekle birlikte dusur;
		// soru isareti kirpildiysa ve metin devam ediyorsa cumleyi noktayla kapat.
		let out = text.replace(
			GREETING_QUESTION,
			(_m, pre: string, _phrase: string, post: string | undefined) => {
				const punctPre = /[,;:]/.test(pre);
				const hadQuestion = Boolean(post && post.includes("?"));
				if (punctPre) return hadQuestion ? ". " : "";
				return pre;
			},
		);
		// Artiklari topla: "selam, " -> "selam", ". , anlat" -> ". anlat", cift bosluk.
		out = out.replace(/[ \t]*[,;:]+[ \t]*([.!?\n]|$)/gu, "$1");
		out = out.replace(/([.!?\n])[ \t]*[,;:]+[ \t]*/gu, "$1 ");
		out = out.replace(/[ \t]{2,}/gu, " ");
		return out;
	}

	push(chunk: string): string {
		if (this.released) return chunk;
		this.buffer += chunk;
		if (this.buffer.length < this.window) return "";
		this.released = true;
		const head = this.clean(this.buffer);
		this.buffer = "";
		return head;
	}

	flush(): string {
		if (this.released) return "";
		this.released = true;
		const head = this.clean(this.buffer);
		this.buffer = "";
		return head;
	}
}
