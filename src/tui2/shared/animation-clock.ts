/** One shared busy-state clock. Individual animated components own no timers. */
// A clock tick still commits the App root and runs the Ink/Yoga frame pipeline,
// even when memoized transcript children skip their markdown work. Keep cosmetic
// animation near the provider stream cadence instead of repainting at 8 FPS.
export const ANIMATION_TICK_MS = 300;

/** Persistent goal metadata must not keep an otherwise idle TUI repainting. */
export function shouldTickAnimationClock(
	busy: boolean,
	ultraPicked: boolean,
): boolean {
	return busy || ultraPicked;
}

export function animationFrame(
	elapsedMs: number,
	frameMs: number,
	frameCount: number,
): number {
	if (frameCount <= 0 || frameMs <= 0) return 0;
	return Math.floor(Math.max(0, elapsedMs) / frameMs) % frameCount;
}
