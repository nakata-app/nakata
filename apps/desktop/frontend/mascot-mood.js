// How the mascot reacts to a finished turn, beyond tool results: what the
// reply says (an apology, a finished job), how the user just spoke to it
// (thanks, frustration) and what kind of work it was (research). Kept light:
// a mood repeats with a sibling face instead of the same one twice in a row.

const SORRY = /(?<![\p{L}])(üzgünüm|maalesef|yapamıyorum|yapamam|yapılamadı|başaramadım|sorry|unfortunately|i can(?:'|no)t|i'm unable|unable to|couldn't|could not)(?![\p{L}])/iu;
const DONE = /(✅|🎉|(?<![\p{L}])(tamamlandı|tamamdır|hazır|bitti|başarıyla|halloldu|done|all set|completed|finished|ready|successfully)(?![\p{L}]))/iu;
const THANKS = /(?<![\p{L}])(teşekkür|teşekkürler|sağ ?ol|eyvallah|harika|süper|mükemmel|efsane|çok iyi|bravo|thanks|thank you|great|awesome|perfect|amazing|nice)(?![\p{L}])|❤️|🙏|👏|🔥/iu;
const FRUSTRATED = /(?<![\p{L}])(olmadı|olmuyor|yine mi|saçma|berbat|bozuk|yanlış|çalışmıyor|neden olmuyor|wrong|broken|doesn'?t work|not working|again\?)(?![\p{L}])|😡|🤬|😤/iu;

/**
 * A mood read from the words of the turn, or null when the words say nothing
 * special. `reply` is the agent's answer, `user` the message it answered.
 */
export function textMood(reply, user = "") {
	const text = String(reply || "");
	const said = String(user || "");
	const head = text.slice(0, 400);
	const tail = text.slice(-400);
	if (SORRY.test(head) || SORRY.test(tail)) return "sad";
	if (THANKS.test(said) && said.length < 160) return "happy";
	if (FRUSTRATED.test(said)) return "attentive";
	if (DONE.test(tail) || DONE.test(head)) return "happy";
	return null;
}

/** The face for a mood from the work itself: research reads as curious. */
export function workMood(toolNames = []) {
	const web = toolNames.filter((n) => /^(WebSearch|WebFetch)/.test(n)).length;
	if (web >= 3) return "excited";
	if (web >= 1) return "curious";
	return null;
}

const SIBLINGS = { happy: "wink", wink: "happy", excited: "happy", curious: "attentive", attentive: "thinking", sad: "unsure", surprised: "unsure" };

/** The same lively face twice in a row gets its sibling, so it stays fresh. */
export function varyMood(mood, last) {
	if (!mood || mood === "neutral" || mood !== last) return mood;
	return SIBLINGS[mood] ?? mood;
}
