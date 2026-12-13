/** The kitty mascot stays in the code base (shared/kitty.ts) but is inactive by
 *  default: the animated pilot hero is the welcome mascot. SVELKA_MASCOT=cat turns
 *  the kitty back on everywhere it used to appear (compact welcome, idle mascot
 *  between turns, the aurora companion). */
export function catMascotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return /^(cat|kitty)$/i.test((env.SVELKA_MASCOT ?? "").trim());
}
